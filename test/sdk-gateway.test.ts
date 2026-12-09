import { afterEach, describe, expect, it } from "vitest";
import { createGateway } from "../src/gateway/index.js";
import { createToolRunner, toAiSdkTools, toAnthropicTools, toOpenAITools } from "../src/sdk/format.js";
import { alice, apiSignIn, bob, BASE, header, makeApiEnv, type ApiEnv } from "./helpers/api-env.js";

const json = async (p: Promise<Response>): Promise<any> => (await p).json();
let env: ApiEnv;
afterEach(async () => env?.close());

const approveAt = async (e: ApiEnv, url: string, who = alice) => {
  const page = await e.handlers.approve(new Request(url, { headers: { "x-user": header(who) } }));
  const cookie = (page.headers.get("set-cookie") ?? "").split(";")[0]!;
  return e.handlers.approve(new Request(url, { method: "POST", headers: { "x-user": header(who), cookie, origin: BASE, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ n: cookie.split("=")[1]!, decision: "approve" }) }));
};

describe("tools(), available() and call() statuses", () => {
  it("lists a directory, offers only connected tools, and answers needs_sign_in until connected", async () => {
    env = await makeApiEnv();
    const c = env.connector;
    expect((await c.tools(alice)).length).toBe(0);
    expect((await c.tools(alice, { connect: true })).map((t) => t.name)).toEqual(["connect_testapi", "connect_keyapi"]);
    const before = await c.available(alice);
    expect(before.map((r) => [r.id, r.status, r.kind])).toEqual([["testapi", "available", "api"], ["keyapi", "available", "api"]]);
    expect(before[0]).toMatchObject({ name: "Test API", icon: "testapi", risk: "message", url: `${BASE}/api/connector/connect?app=testapi` });
    const r = await c.call(alice, { app: "testapi", tool: "ping" });
    expect(r.status).toBe("needs_sign_in");
    expect(await c.call(alice, { app: "testapi", tool: "nope" })).toMatchObject({ status: "error", code: "tool_unknown" });
    expect(await c.call(alice, { app: "testapi", tool: "ping", input: { q: 5 } })).toMatchObject({ status: "error", code: "input_invalid" });

    await apiSignIn(env, alice);
    expect((await c.available(alice)).find((r) => r.id === "testapi")).toMatchObject({ status: "connected" });
    expect((await c.tools(alice)).map((t) => t.name)).toContain("testapi__ping");
    // Bob has connected nothing.
    expect(await c.tools(bob)).toEqual([]);
  });

  it("asks before anything beyond a read, and always before a message, whatever the host hook says", async () => {
    env = await makeApiEnv({ config: { hooks: { decide: () => "allow" as const } } });
    await apiSignIn(env, alice);
    const c = env.connector;
    expect(await c.call(alice, { app: "testapi", tool: "ping" })).toMatchObject({ status: "ok" });
    const note = await c.call(alice, { app: "testapi", tool: "send_note", input: { to: "a@b.example", text: "hi" } });
    expect(note.status).toBe("needs_approval");
    expect(env.mock.apiCalls.filter((x) => x.method === "POST")).toHaveLength(0);
    if (note.status !== "needs_approval") return;
    // The approval page is the person's: no session, another person's session, and an agent's own id all fail.
    expect((await env.handlers.approve(new Request(note.request.approveUrl))).status).toBe(401);
    expect((await approveAt(env, note.request.approveUrl, bob)).status).toBe(404);
    // Quoting the id before the person has approved changes nothing.
    expect(await c.call(alice, { app: "testapi", tool: "send_note", input: { to: "a@b.example", text: "hi" }, approval: { id: note.request.id } })).toMatchObject({ status: "needs_approval" });
    expect(env.mock.apiCalls.filter((x) => x.method === "POST")).toHaveLength(0);
    expect((await approveAt(env, note.request.approveUrl)).status).toBe(303);
    // Bound to the exact input: other arguments don't ride on it.
    expect(await c.call(alice, { app: "testapi", tool: "send_note", input: { to: "c@d.example", text: "hi" }, approval: { id: note.request.id } })).toMatchObject({ status: "denied" });
    expect(await c.call(alice, { app: "testapi", tool: "send_note", input: { to: "a@b.example", text: "hi" }, approval: { id: note.request.id } })).toMatchObject({ status: "ok" });
    // Once only.
    expect(await c.call(alice, { app: "testapi", tool: "send_note", input: { to: "a@b.example", text: "hi" }, approval: { id: note.request.id } })).toMatchObject({ status: "denied" });
    expect(env.mock.apiCalls.filter((x) => x.method === "POST")).toHaveLength(1);
    // A host can tighten: deny everything.
    const strict = await makeApiEnv({ config: { hooks: { decide: () => "deny" as const } } });
    try {
      await apiSignIn(strict, alice);
      expect(await strict.connector.call(alice, { app: "testapi", tool: "ping" })).toMatchObject({ status: "denied" });
    } finally {
      await strict.close();
    }
  });
});

describe("formatters", () => {
  it("produce valid JSON-schema tool definitions for each model API", async () => {
    env = await makeApiEnv();
    await apiSignIn(env, alice);
    const tools = await env.connector.tools(alice);
    const walk = (s: any) => {
      expect(s.type).toBe("object");
      expect(typeof s.properties).toBe("object");
      expect(s.$schema).toBeUndefined();
    };
    for (const t of toOpenAITools(tools)) {
      expect(t.function!.name).toMatch(/^[a-z0-9_]{1,64}$/);
      walk(t.function!.parameters);
    }
    for (const t of toAnthropicTools(tools)) walk(t.input_schema);
    expect(toOpenAITools(tools, { format: "responses" })[0]).toMatchObject({ type: "function", name: expect.any(String) });
    const ai = toAiSdkTools(env.connector, alice);
    const first = Object.values(await ai)[0] as any;
    expect(typeof first.execute).toBe("function");
    expect(first.description.length).toBeGreaterThan(5);
  });

  it("the tool runner never approves by itself, and approves only when the host's confirm says yes", async () => {
    env = await makeApiEnv();
    await apiSignIn(env, alice);
    const bare = createToolRunner(env.connector, alice);
    expect((await bare("testapi__send_note", { to: "a@b.example", text: "x" })).status).toBe("needs_approval");
    expect(await createToolRunner(env.connector, alice, { confirm: () => false })("testapi__send_note", { to: "a@b.example", text: "x" })).toMatchObject({ status: "denied" });
    expect((await createToolRunner(env.connector, alice, { confirm: () => true })("testapi__send_note", { to: "a@b.example", text: "x" })).status).toBe("ok");
  });
});

describe("gateway", () => {
  const rpc = (gw: (r: Request) => Promise<Response>, who: object | null, method: string, params: object = {}, extra: Record<string, string> = {}) =>
    gw(new Request(`${BASE}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...(who ? { "x-user": JSON.stringify(who) } : {}), ...extra }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) }));

  it("lists only the caller's connected apps, runs them, and refuses unauthenticated or foreign-origin calls", async () => {
    env = await makeApiEnv();
    await apiSignIn(env, alice);
    const gw = createGateway(env.connector, { resolvePrincipal: (r) => (r.headers.get("x-user") ? JSON.parse(r.headers.get("x-user")!) : null) });

    const listed = await json(rpc(gw, alice, "tools/list"));
    const names = listed.result.tools.map((t: any) => t.name);
    expect(names).toContain("testapi__ping");
    expect(names.some((n: string) => n.startsWith("keyapi__"))).toBe(false);
    // approval_id exists only where approval can be needed.
    const byName = Object.fromEntries(listed.result.tools.map((t: any) => [t.name, t]));
    expect(byName["testapi__send_note"].inputSchema.properties.approval_id).toBeDefined();
    expect(byName["testapi__ping"].inputSchema.properties.approval_id).toBeUndefined();

    expect((await json(rpc(gw, bob, "tools/list"))).result.tools).toEqual([]);
    expect((await rpc(gw, null, "tools/list")).status).toBe(401);
    expect((await rpc(gw, alice, "tools/list", {}, { origin: "https://evil.example" })).status).toBe(403);

    const ping = await json(rpc(gw, alice, "tools/call", { name: "testapi__ping", arguments: { q: "yo" } }));
    expect(JSON.parse(ping.result.content[0].text)).toMatchObject({ ok: true, q: { q: "yo" } });

    // The person's token is not Bob's: his call for Alice's app is a sign-in prompt.
    const foreign = await json(rpc(gw, bob, "tools/call", { name: "testapi__ping", arguments: {} }));
    expect(foreign.result.content[0].text).toContain("not connected");
    expect(env.mock.apiCalls.filter((c) => c.path.startsWith("/api/echo"))).toHaveLength(1);
  });

  it("holds a message until the person approves at the page, and an invented approval id does nothing", async () => {
    env = await makeApiEnv();
    await apiSignIn(env, alice);
    const gw = createGateway(env.connector, { resolvePrincipal: (r) => (r.headers.get("x-user") ? JSON.parse(r.headers.get("x-user")!) : null) });
    const args = { to: "a@b.example", text: "hello" };
    const first = await json(rpc(gw, alice, "tools/call", { name: "testapi__send_note", arguments: args }));
    const sc = first.result.structuredContent;
    expect(sc.status).toBe("needs_approval");
    const forged = await json(rpc(gw, alice, "tools/call", { name: "testapi__send_note", arguments: { ...args, approval_id: "forged" } }));
    expect(forged.result.isError).toBe(true);
    const unapproved = await json(rpc(gw, alice, "tools/call", { name: "testapi__send_note", arguments: { ...args, approval_id: sc.approval_id } }));
    expect(unapproved.result.structuredContent.status).toBe("needs_approval");
    expect(env.mock.apiCalls.filter((c) => c.method === "POST")).toHaveLength(0);
    expect((await approveAt(env, sc.approve_url)).status).toBe(303);
    const done = await json(rpc(gw, alice, "tools/call", { name: "testapi__send_note", arguments: { ...args, approval_id: sc.approval_id } }));
    expect(done.result.isError).toBeUndefined();
    expect(env.mock.apiCalls.filter((c) => c.method === "POST")).toHaveLength(1);
  });
});
