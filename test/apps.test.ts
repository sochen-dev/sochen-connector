import { describe, expect, it } from "vitest";
import { htmlToText } from "../src/api/shape.js";
import { resolveRequest } from "../src/api/run.js";
import { gmailRaw } from "../src/catalog/api-kit.js";
import { builtinCatalog } from "../src/catalog/index.js";
import type { ApiApp } from "../src/catalog/api.js";
import { inputJsonSchema } from "../src/catalog/api-validate.js";

const apiApps = builtinCatalog.filter((a): a is ApiApp => a.kind === "api");

describe("the six built-in API apps", () => {
  it("are pinned to https, carry scopes, compile their schemas, and rate their worst tool", () => {
    expect(apiApps.map((a) => a.id)).toEqual(["gmail", "google-calendar", "google-drive", "google-sheets", "outlook", "slack"]);
    const order = ["read", "act", "message", "money"];
    for (const a of apiApps) {
      for (const o of [a.baseUrl, ...a.extraOrigins]) expect(new URL(o).protocol).toBe("https:");
      if (a.auth.type === "oauth2") {
        expect(a.auth.scopes.length).toBeGreaterThan(0);
        for (const e of [a.auth.authorizationEndpoint, a.auth.tokenEndpoint]) expect(e.startsWith("https://")).toBe(true);
      }
      expect(a.docs).toMatch(/^https:\/\//);
      for (const t of a.tools) expect(inputJsonSchema(t).type).toBe("object");
      const worst = a.tools.map((t) => order.indexOf(t.risk)).reduce((x, y) => Math.max(x, y));
      expect(order[worst]).toBe(a.risk);
    }
  });

  it("never offer deletes, sharing, mail rules, forwarding or account settings", () => {
    const banned = /(^|_)(delete|remove|purge|share|permission|forward|filter|settings|rule|unsubscribe|empty)(_|$)/;
    for (const a of apiApps) for (const t of a.tools) expect(`${a.id}.${t.name}`).not.toMatch(new RegExp(`\.${banned.source}`));
    // Calendar invites never email guests: events carry no attendee list.
    const cal = apiApps.find((a) => a.id === "google-calendar")!;
    const create = cal.tools.find((t) => t.name === "create_event")!;
    expect(create.request(create.input.parse({ calendar_id: "primary", title: "Lunch", start: "2030-01-01T12:00:00", end: "2030-01-01T13:00:00" })).query).toMatchObject({ sendUpdates: "none" });
  });

  it("build requests that resolve inside their own origin", () => {
    const gmail = apiApps.find((a) => a.id === "gmail")!;
    const find = gmail.tools.find((t) => t.name === "find_threads")!;
    const url = resolveRequest(gmail, find.request(find.input.parse({ query: "from:a" })), false);
    expect(url.url.origin).toBe("https://gmail.googleapis.com");
  });
});

describe("shapers", () => {
  it("gmailRaw refuses header injection and encodes the body", () => {
    expect(() => gmailRaw({ to: ["a@b.example\r\nBcc: x@y.example"], subject: "s", body: "b" })).toThrow();
    expect(() => gmailRaw({ to: ["a@b.example"], subject: "s\nBcc: x@y.example", body: "b" })).toThrow();
    const raw = Buffer.from(gmailRaw({ to: ["a@b.example"], subject: "Hi", body: "Line one\nLine two" }), "base64url").toString();
    expect(raw).toContain("To: a@b.example");
    expect(raw).toContain("Content-Transfer-Encoding: base64");
    expect(raw).not.toContain("Line one");
  });

  it("htmlToText drops scripts, styles and tags but keeps the words", () => {
    const t = htmlToText("<html><head><title>x</title><style>p{}</style></head><body><script>steal()</script><p>Hello &amp; <b>welcome</b></p><p>Bye</p></body></html>");
    expect(t).toContain("Hello & welcome");
    expect(t).toContain("Bye");
    expect(t).not.toMatch(/steal|p\{\}|<b>/);
  });
});
