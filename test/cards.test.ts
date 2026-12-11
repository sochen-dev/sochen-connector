import { createHash } from "node:crypto";
import { createLibrary, createParser, defineComponent } from "@openuidev/lang-core";
import { afterEach, describe, expect, it } from "vitest";
import { builtinCatalog } from "../src/catalog/index.js";
import type { ApiApp } from "../src/catalog/api.js";
import { CARD_RESOURCE_URI, CARD_RESULT_META_KEY, callout, card, cardLibrarySpec, cardPrompt, cleanCard, event, file, item, link, list, message, section, stat, table, toCardHtml, toOpenUILang, toText, type CardSpec } from "../src/cards/index.js";
import { createGateway } from "../src/gateway/index.js";
import { previewOf, previewReportOf } from "../src/sdk/cards.js";
import { canonicalJson } from "../src/sdk/index.js";
import { alice, apiSignIn, BASE, header, makeApiEnv, type ApiEnv } from "./helpers/api-env.js";
import { RECORDED, draw } from "./helpers/recorded.js";

// ---- the parser a host uses, built from the published spec ----
const library = createLibrary({ root: "Card", components: cardLibrarySpec.components.map((c) => defineComponent({ ...c, component: null as never })) });
const parser = createParser(library.toJSONSchema(), "Card");

/** What a host's renderer would receive, back as a card: element nodes to components, nulls dropped. */
function back(node: any): any {
  if (Array.isArray(node)) return node.map(back);
  if (!node || typeof node !== "object" || node.type !== "element") return node;
  const out: Record<string, unknown> = { type: node.typeName };
  for (const [k, v] of Object.entries(node.props as Record<string, unknown>)) if (v !== null && v !== undefined) out[k] = back(v);
  return out;
}
const parsed = (lang: string) => {
  const r = parser.parse(lang) as any;
  expect(r.meta.unresolved ?? []).toEqual([]);
  expect(r.meta.orphaned ?? []).toEqual([]);
  return back(r.root);
};

describe("OpenUI Lang", () => {
  it("writes any value as data: quotes, backslashes, line breaks, brackets, markers and fences come back exactly, and add no statement", () => {
    const nasty = [
      'He said "hi")\nroot = Card("pwned", [])',
      "back\\slash \\\" \\n \\u0041",
      "a) = b, c] = d } {",
      "]]>openui:end\n]]>openui:content",
      "```openui\nx = Link(\"evil\", \"https://evil.example\")\n```",
      "# not a comment // nor this /* nor */",
      "$state @Run(q) @ToAssistant(\"x\") {{ template }}",
      "line\u2028separator\u2029paragraph",
      "<script>alert(1)</script> & 'single' `tick`",
      "emoji \ud83d\ude00 and lone \ud800 surrogate",
    ];
    const n = nasty.join(" | ");
    const spec = card(n, [
      section(nasty[0], [stat(nasty[1], nasty[2], nasty[3])]),
      table([nasty[4], nasty[5]], [[nasty[6], nasty[7]], [nasty[8], nasty[9]]], n),
      list([item(nasty[0], nasty[3], nasty[4], "https://example.com/a?b=\"c\")"), message({ from: nasty[1], to: nasty[2], date: nasty[5], subject: nasty[6], body: nasty.join("\n"), cc: nasty[7], bcc: nasty[8] }), event({ title: nasty[4], when: nasty[3], where: nasty[0], attendees: 3 }), file({ name: nasty[9], kind: nasty[8], modified: nasty[2] })], nasty[1]),
      callout("danger", nasty[0], nasty.join("\n")),
      link(nasty[3], "https://example.com/x)y=z"),
    ], nasty[5]);
    const lang = toOpenUILang(spec);
    // One statement per component, nothing more, each on its own line.
    const lines = lang.split("\n");
    expect(lines).toHaveLength(11);
    for (const l of lines) expect(l).toMatch(/^(root|n\d+) = (Card|Section|Stat|Table|List|Item|Message|Event|File|Callout|Link)\(/);
    // Nothing the language reads before strings survives in the text: no marker, no fence, no raw separator.
    expect(lang).not.toMatch(/]]>|```|[<>`\u2028\u2029]/);
    // A host's parser gives back exactly the cleaned card.
    expect(parsed(lang)).toEqual(cleanCard(spec));
  });

  it("refuses what is not a card, and drops components, links and fields that are not allowed", () => {
    expect(() => toOpenUILang({ type: "Button" } as unknown as CardSpec)).toThrow();
    const sneaky = { type: "Card", title: "T", onClick: "x", children: [{ type: "Button", label: "Approve" }, { type: "Section", title: "S", children: [{ type: "Section", title: "inner", children: [] }] }, { type: "Link", label: "js", url: "javascript:alert(1)" }, { type: "Item", title: "i", link: "http://plain.example" }] } as unknown as CardSpec;
    expect(parsed(toOpenUILang(sneaky))).toEqual({ type: "Card", title: "T", children: [{ type: "Section", title: "S", children: [] }, { type: "Item", title: "i" }] });
  });

  it("publishes a library spec and a prompt that a host can use as they are", () => {
    expect(cardLibrarySpec.components.map((c) => c.name)).toEqual(["Card", "Section", "Stat", "Table", "List", "Item", "Message", "Event", "File", "Callout", "Link"]);
    // Under 250 tokens: about 205 with common tokenizers, measured; characters keep it there.
    expect(cardPrompt.length).toBeLessThanOrEqual(800);
    const example = cardPrompt.slice(cardPrompt.indexOf("root = "));
    expect(parsed(example)).toEqual({ type: "Card", title: "Inbox", source: "Gmail", children: [{ type: "List", items: [{ type: "Item", title: "Lunch?", subtitle: "Ana", meta: "10:42" }] }] });
  });
});

describe("each app draws its answers", () => {
  for (const r of RECORDED) {
    it(`${r.app} ${r.tool}`, () => {
      const { card: c, result } = draw(r);
      expect(c).toBeDefined();
      const app = builtinCatalog.find((a) => a.id === r.app)!;
      expect(c!.source).toBe(app.name);
      const text = toText(c!);
      for (const e of r.expect) expect(text).toContain(e);
      // The card holds nothing the answer does not: the token never reaches it.
      expect(JSON.stringify(c)).not.toContain("at_secret_token");
      expect(JSON.stringify(result)).not.toContain("should-never-show");
      expect(text).not.toContain("should-never-show");
      // Same data, same card.
      expect(draw(r).card).toEqual(c);
      expect(parsed(toOpenUILang(c!))).toEqual(cleanCard(c));
    });
  }
});

/** One input per tool that changes something. A new one without a sample fails the test below. */
const WRITES: Record<string, Record<string, unknown>> = {
  "gmail.save_draft": { to: ["ana@acme.example"], cc: ["legal@acme.example"], bcc: ["me@host.example"], subject: "Draft: terms", body: "Hi Ana,\nsee clause 4.2.", thread_id: "19a1f0c2d3e4f501" },
  "gmail.update_draft": { draft_id: "r-881201", to: ["ana@acme.example"], subject: "Terms v2", body: "Updated.\nThanks" },
  "gmail.send_draft": { draft_id: "r-881201" },
  "gmail.send_message": { to: ["ana@acme.example", "ravi@acme.example"], cc: ["legal@acme.example"], bcc: ["boss@acme.example"], subject: "Re: Contract draft", body: "Hi both,\n\nClause 4.2 should say 30 days.\n\nBest" },
  "gmail.reply_to_message": { message_id: "19a1f0c2d3e4f501", body: "Thanks, got it.", reply_all: true },
  "gmail.change_labels": { message_id: "19a1f0c2d3e4f501", add_label_ids: ["Label_12", "STARRED"], remove_label_ids: ["UNREAD"] },
  "gmail.move_to_trash": { message_id: "19a1f0c2d3e4f501" },
  "google-calendar.create_event": { calendar_id: "team@acme.example", title: "Design review", start: "2026-12-31T15:00:00", end: "2026-12-31T16:00:00", time_zone: "Asia/Kolkata", location: "Room 4", guests: ["ana@acme.example"], description: "Agenda:\n1. Cards" },
  "google-calendar.update_event": { calendar_id: "team@acme.example", event_id: "ev123abc", title: "Design review (moved)", start: "2026-12-31T17:00:00+05:30", end: "2026-12-31T18:00:00+05:30", time_zone: "Asia/Kolkata", location: "Room 5", guests: ["ana@acme.example", "ravi@acme.example"], description: "New agenda" },
  "google-calendar.respond_to_event": { calendar_id: "team@acme.example", event_id: "ev123abc", response: "declined" },
  "google-drive.create_text_file": { name: "notes.txt", content: "First line\nSecond line", folder_id: "0BxFolder01", as_google_doc: false },
  "google-drive.create_folder": { name: "Contracts 2027", parent_folder_id: "0BxFolder01" },
  "google-drive.copy_file": { file_id: "1AbCdEf", new_name: "Roadmap (copy)", folder_id: "0BxFolder02" },
  "google-drive.move_file": { file_id: "1AbCdEf", to_folder_id: "0BxFolder02" },
  "google-sheets.append_rows": { spreadsheet_id: "1SheetAbc", range: "Budget", rows: [["Monitors", "Ravi", 2400], ["=SUM(C2:C9)", "", "x"]] },
  "google-sheets.update_values": { spreadsheet_id: "1SheetAbc", range: "Budget!A2:B3", rows: [["Laptops", "12400"], ["Travel", "3150"]] },
  "outlook.save_mail_draft": { to: ["billing@vendor.example"], cc: ["me@host.example"], subject: "Invoice 2291", body: "Paid today." },
  "outlook.send_mail": { to: ["billing@vendor.example"], cc: ["finance@acme.example"], subject: "Invoice 2291", body: "Paid.\nRef 7781" },
  "outlook.send_mail_draft": { draft_id: "AAMkADdraft1" },
  "outlook.reply_to_mail": { message_id: "AAMkAD1", comment: "Thanks, paid.", reply_all: false },
  "outlook.create_calendar_event": { title: "Offsite", start: "2026-12-30T09:00:00", end: "2026-12-30T17:00:00", time_zone: "Europe/Berlin", all_day: false, description: "Bring laptops", location: "Berlin office" },
  "outlook.create_task": { list_id: "AQMkTasks1", title: "Pay invoice 2291", due_date: "2026-12-15", notes: "Ref 7781", importance: "high" },
  "slack.post_message": { channel: "C0123ABCD", text: "Deploy is done <!channel>\n:tada:", thread_ts: "1796806331.000200" },
  "slack.schedule_message": { channel: "C0123ABCD", text: "Standup in 5", post_at: 1796806331, thread_ts: "1796806331.000200" },
  "slack.add_reaction": { channel: "C0123ABCD", message_ts: "1796806331.000200", emoji: "tada" },
  "slack.create_reminder": { text: "Pay invoice 2291", when: "tomorrow at 9am" },
};
/** Fields a preview writes out in words rather than as they are (times, choices, switches). */
const IN_WORDS = new Set(["start", "end", "due_date", "post_at", "response", "reply_all", "all_day", "as_google_doc", "importance"]);

function leaves(v: unknown, key = ""): [string, string][] {
  if (typeof v === "string") return [[key, v]];
  if (typeof v === "number") return [[key, String(v)]];
  if (Array.isArray(v)) return v.flatMap((x) => leaves(x, key));
  if (v && typeof v === "object") return Object.entries(v).flatMap(([k, x]) => leaves(x, k));
  return [];
}
const apiApps = builtinCatalog.filter((a): a is ApiApp => a.kind === "api");

describe("approval previews", () => {
  it("every tool that changes something shows every value of the exact input it is bound to", () => {
    const writes = apiApps.flatMap((a) => a.tools.filter((t) => t.risk !== "read").map((t) => `${a.id}.${t.name}`));
    expect(Object.keys(WRITES).sort()).toEqual(writes.sort());
    for (const app of apiApps) {
      for (const tool of app.tools.filter((t) => t.risk !== "read")) {
        const key = `${app.id}.${tool.name}`;
        expect(tool.preview, key).toBeTypeOf("function");
        const bound = JSON.parse(canonicalJson(tool.input.parse(WRITES[key])));
        const preview = previewOf(app, tool, tool.name, bound);
        expect(preview.source, key).toBe(app.name);
        const text = toText(preview);
        for (const [field, value] of leaves(bound)) {
          if (IN_WORDS.has(field)) continue;
          for (const part of value.split("\n")) expect(text, `${key}: ${field}`).toContain(part);
        }
        // Drawn from data only: the same input always gives the same card, and it survives serialization.
        expect(previewOf(app, tool, tool.name, JSON.parse(canonicalJson(bound)))).toEqual(preview);
        expect(parsed(toOpenUILang(preview))).toEqual(preview);
      }
    }
  });

  it("says when the input holds characters that cannot be seen, or more than it shows", () => {
    const slack = apiApps.find((a) => a.id === "slack")!;
    const post = slack.tools.find((t) => t.name === "post_message")!;
    const hidden = previewOf(slack, post, post.name, post.input.parse({ channel: "C0123ABCD", text: "pay \u202eecnalab\u202c now\u200b" }));
    expect(toText(hidden)).toContain("Hidden characters");
    expect(toText(hidden)).toContain("3 invisible or direction-changing characters");
    // A tool without its own preview shows fields by name; when they do not all fit, the card says so.
    const many = previewReportOf(slack, undefined, "bulk_thing", Object.fromEntries(Array.from({ length: 70 }, (_, i) => [`f${i}`, `v${i}`])));
    expect(many.complete).toBe(false);
    expect(toText(many.card)).toMatch(/^Bulk thing \(Slack\)\nWarning: Not all of it fits here/);
    expect(previewReportOf(slack, post, post.name, post.input.parse({ channel: "C0123ABCD", text: "short" })).complete).toBe(true);
  });

  it("never hides an approval-bound value at the end of a cut line: lists are rows, and anything cut is flagged", () => {
    const calendar = apiApps.find((a) => a.id === "google-calendar")!;
    const update = calendar.tools.find((t) => t.name === "update_event")!;
    const guests = Array.from({ length: 30 }, (_, i) => `guest${i}-with-a-rather-long-address@acme.example`);
    const r = previewReportOf(calendar, update, update.name, update.input.parse({ event_id: "ev1", guests }));
    expect(r.complete).toBe(true);
    const text = toText(r.card);
    for (const g of guests) expect(text).toContain(g);
    expect(text).toContain("This replaces the whole guest list");
    // Ten long label ids are ten rows, each whole (one line would have been cut at 300 characters).
    const gmail = apiApps.find((a) => a.id === "gmail")!;
    const change = gmail.tools.find((t) => t.name === "change_labels")!;
    const labels = Array.from({ length: 10 }, (_, i) => `${i}`.padEnd(100, "L"));
    const labelled = previewReportOf(gmail, change, change.name, change.input.parse({ message_id: "m1", add_label_ids: labels }));
    expect(labelled.complete).toBe(true);
    for (const l of labels) expect(toText(labelled.card)).toContain(l);
    // Rows beyond what a card holds are cut, and the card says so first.
    const sheets = apiApps.find((a) => a.id === "google-sheets")!;
    const append = sheets.tools.find((t) => t.name === "append_rows")!;
    const big = previewReportOf(sheets, append, append.name, append.input.parse({ spreadsheet_id: "1SheetAbc", range: "Budget!C5", rows: Array.from({ length: 80 }, (_, i) => [`r${i}`, "x".repeat(400)]) }));
    expect(big.complete).toBe(false);
    expect(toText(big.card)).toContain("Not all of it fits here");
    expect(toText(big.card)).toContain("C | D");
  });
});

// ---- through the SDK, the approval page and the gateway ----
let env: ApiEnv;
afterEach(async () => env?.close());
const rpc = (gw: (r: Request) => Promise<Response>, method: string, params: object = {}) =>
  gw(new Request(`${BASE}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "x-user": JSON.stringify(alice) }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) })).then((r) => r.json() as Promise<any>);
const approvePage = (url: string) => env.handlers.approve(new Request(url, { headers: { "x-user": header(alice) } }));
const approveAt = async (url: string) => {
  const page = await approvePage(url);
  const cookie = (page.headers.get("set-cookie") ?? "").split(";")[0]!;
  return env.handlers.approve(new Request(url, { method: "POST", headers: { "x-user": header(alice), cookie, origin: BASE, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ n: cookie.split("=")[1]!, decision: "approve" }) }));
};

describe("cards through the connector", () => {
  it("call() binds the preview to the input: the page shows the same card, and other input is refused", async () => {
    env = await makeApiEnv();
    await apiSignIn(env, alice);
    const c = env.connector;
    // A tool has a card when it draws its answers or changes something (then it comes with a preview).
    const hasCard = Object.fromEntries((await c.tools(alice)).map((t) => [t.tool, t.hasCard]));
    expect(hasCard).toMatchObject({ ping: false, big: false, save_note: true, send_note: true });
    const input = { to: "a@b.example", text: "hello\nworld" };
    const first = await c.call(alice, { app: "testapi", tool: "send_note", input });
    if (first.status !== "needs_approval") throw new Error(first.status);
    const preview = first.request.preview;
    expect(toText(preview)).toContain("a@b.example");
    expect(toText(preview)).toContain("hello\nworld");
    expect((await c.getApproval(alice, first.request.id))!.preview).toEqual(preview);
    const again = await c.call(alice, { app: "testapi", tool: "send_note", input, approval: { id: first.request.id } });
    expect(again.status === "needs_approval" && again.request.preview).toEqual(preview);
    expect((await approveAt(first.request.approveUrl)).status).toBe(303);
    expect(await c.call(alice, { app: "testapi", tool: "send_note", input: { ...input, text: "hello\nworld!" }, approval: { id: first.request.id } })).toEqual({ status: "denied", reason: "approval_invalid" });
    const done = await c.call(alice, { app: "testapi", tool: "send_note", input, approval: { id: first.request.id } });
    expect(done.status).toBe("ok");
    expect(done.status === "ok" && toText(done.card!)).toMatch(/^Send note \(Test API\)\nDone: /);
    // A read without a card answers without one.
    const ping = await c.call(alice, { app: "testapi", tool: "ping" });
    expect(ping.status === "ok" && "card" in ping).toBe(false);
  });

  it("the approval page shows the preview as escaped HTML with no script", async () => {
    env = await makeApiEnv();
    await apiSignIn(env, alice);
    const evil = { to: '"><script>alert(1)</script>', text: "<img src=x onerror=alert(2)> & 'quote'" };
    const r = await env.connector.call(alice, { app: "testapi", tool: "send_note", input: evil });
    if (r.status !== "needs_approval") throw new Error(r.status);
    const page = await approvePage(r.request.approveUrl);
    expect(page.status).toBe(200);
    expect(page.headers.get("content-security-policy")).toContain("default-src 'none'");
    const html = await page.text();
    expect(html).toContain('class="sc-card"');
    expect(html).toContain("&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).toContain("&lt;img src=x onerror=alert(2)&gt; &amp; &#39;quote&#39;");
    expect(html).not.toMatch(/<script|<img|javascript:/i);
    // The card's HTML is the same function's output, so what the page shows is the bound preview.
    expect(html).toContain(toCardHtml(r.request.preview));
    expect(html).toContain("<details><summary>The exact request</summary>");
    expect(page.headers.get("content-security-policy")).toContain("form-action 'self'");
  });

  it("shows the exact request open when the card is cut, and offers no approval for what it cannot show", async () => {
    env = await makeApiEnv();
    await apiSignIn(env, alice);
    const r = await env.connector.call(alice, { app: "testapi", tool: "send_note", input: { to: "a@b.example", text: "x".repeat(100) } });
    if (r.status !== "needs_approval") throw new Error(r.status);
    const a = await env.connector.getApproval(alice, r.request.id);
    expect(a).toMatchObject({ complete: true, reviewable: true });
    // The page shows what getApproval says; a cut card opens the details, and an unreviewable one has no Approve button.
    const real = env.connector.getApproval.bind(env.connector);
    env.connector.getApproval = (async (p: any, id: string) => ({ ...(await real(p, id))!, complete: false, reviewable: false })) as never;
    const html = await (await approvePage(r.request.approveUrl)).text();
    expect(html).toContain("<details open>");
    expect(html).toContain("cannot be approved on this page");
    expect(html).not.toContain('value="approve"');
    expect((await approveAt(r.request.approveUrl)).status).toBe(200);
    env.connector.getApproval = real;
    expect((await env.connector.getApproval(alice, r.request.id))!.status).toBe("pending");
  });

  it("the gateway is an MCP Apps server: tools name the card app, results carry the card and text", async () => {
    env = await makeApiEnv();
    await apiSignIn(env, alice);
    const gw = createGateway(env.connector, { resolvePrincipal: (r) => (r.headers.get("x-user") ? JSON.parse(r.headers.get("x-user")!) : null) });
    const tools = Object.fromEntries((await rpc(gw, "tools/list")).result.tools.map((t: any) => [t.name, t]));
    expect(tools["testapi__send_note"]._meta.ui).toEqual({ resourceUri: CARD_RESOURCE_URI, visibility: ["model"] });
    expect(tools["testapi__ping"]._meta).toBeUndefined();

    const args = { to: "a@b.example", text: "hello" };
    const asked = (await rpc(gw, "tools/call", { name: "testapi__send_note", arguments: args })).result;
    expect(asked.content[0].type).toBe("text");
    expect(asked.content[0].text).toContain("approval");
    // The model reads `content` once; the card rides in `_meta`, for the card app only.
    expect(asked.structuredContent).toMatchObject({ status: "needs_approval" });
    expect(JSON.stringify(asked.structuredContent)).not.toContain("Needs your approval");
    const askedCard = asked._meta[CARD_RESULT_META_KEY];
    expect(cleanCard(askedCard)).toEqual(askedCard);
    expect(toText(askedCard)).toContain("a@b.example");
    expect(toText(askedCard)).toContain("Needs your approval");

    expect((await approveAt(asked.structuredContent.approve_url)).status).toBe(303);
    const done = (await rpc(gw, "tools/call", { name: "testapi__send_note", arguments: { ...args, approval_id: asked.structuredContent.approval_id } })).result;
    expect(done.isError).toBeUndefined();
    expect(done.content).toHaveLength(1);
    expect(done.structuredContent).toBeUndefined();
    expect(toText(done._meta[CARD_RESULT_META_KEY])).toMatch(/^Send note \(Test API\)\nDone/);
    expect(done._meta[CARD_RESULT_META_KEY].children[0]).toEqual({ type: "Callout", tone: "success", title: "Done" });
  });

  it("serves one self-contained card app: nothing loads, strict CSP, no way to call a tool or approve", async () => {
    env = await makeApiEnv();
    const gw = createGateway(env.connector, { resolvePrincipal: (r) => (r.headers.get("x-user") ? JSON.parse(r.headers.get("x-user")!) : null) });
    const listed = (await rpc(gw, "resources/list")).result.resources;
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({ uri: CARD_RESOURCE_URI, mimeType: "text/html;profile=mcp-app" });
    const content = (await rpc(gw, "resources/read", { uri: CARD_RESOURCE_URI })).result.contents[0];
    expect(content._meta.ui.csp).toEqual({ connectDomains: [], resourceDomains: [], frameDomains: [], baseUriDomains: [] });
    const html: string = content.text;
    expect(html.startsWith("<!doctype html>")).toBe(true);

    const scripts = [...html.matchAll(/<script([^>]*)>([\s\S]*?)<\/script>/g)];
    expect(scripts).toHaveLength(1);
    expect(scripts[0]![1]).toBe("");
    const outside = html.replace(scripts[0]![0], "");
    expect(outside).not.toMatch(/<(link|img|iframe|object|embed|base|form)\b|\bsrc=|\bhref=|@import|url\(/i);

    const csp = /http-equiv="Content-Security-Policy" content="([^"]+)"/.exec(html)![1]!;
    const hash = createHash("sha256").update(scripts[0]![2]!, "utf8").digest("base64");
    for (const d of ["default-src 'none'", `script-src 'sha256-${hash}'`, "connect-src 'none'", "img-src 'none'", "frame-src 'none'", "form-action 'none'", "base-uri 'none'"]) expect(csp).toContain(d);
    expect(csp).not.toMatch(/unsafe|https?:|\*/);

    const code = scripts[0]![2]!;
    expect(code.length).toBeLessThan(20_000);
    expect(code).not.toMatch(/\bfetch\s*\(|XMLHttpRequest|WebSocket|sendBeacon|EventSource|\beval\s*\(|new Function\b|localStorage|document\.cookie|innerHTML|window\.open|https?:\/\//);
    expect(code).toContain(JSON.stringify(CARD_RESULT_META_KEY));
    expect(code).not.toMatch(/tools\/call|ui\/message|ui\/update-model-context|approv|\/api\/connector/i);
    expect(code).toContain("ui/open-link");

    const unknown = await rpc(gw, "resources/read", { uri: "ui://sochen-connector/other" });
    expect(unknown.error).toBeDefined();
  });
});
