import { afterEach, describe, expect, it } from "vitest";
import { alice, apiSignIn, bob, BASE, header, HOST_CLIENT, makeApiEnv, postForm, type ApiEnv } from "./helpers/api-env.js";
import { makePglite } from "./helpers/pglite.js";

let env: ApiEnv;
afterEach(async () => env?.close());

const connect = async (e: ApiEnv, who = alice, app = "testapi") => {
  const r = await apiSignIn(e, who, app);
  expect(r.callback?.status).toBe(200);
  return r;
};
const ok = async (e: ApiEnv, tool: string, input: unknown = {}, who = alice) => e.connector.call(who, { app: "testapi", tool, input });

describe("API app sign-in with the host's client", () => {
  it("runs PKCE with state and the exact redirect, seals the grant, and calls the API with the token", async () => {
    env = await makeApiEnv();
    await connect(env);
    const q = env.mock.authorizeQueries[0]!;
    expect(q.get("client_id")).toBe(HOST_CLIENT.id);
    expect(q.get("redirect_uri")).toBe(`${BASE}/api/connector/callback`);
    expect(q.get("code_challenge_method")).toBe("S256");
    expect(q.get("scope")).toBe("testprov.read testprov.write");
    expect(q.get("state")!.length).toBeGreaterThan(20);
    expect(env.mock.tokenCalls[0]).toMatchObject({ grant: "authorization_code", clientId: HOST_CLIENT.id, secretOk: true });

    const r = await ok(env, "ping", { q: "hello" });
    expect(r).toMatchObject({ status: "ok", result: { ok: true, q: { q: "hello" } } });
    expect(env.mock.apiCalls.at(-1)!.auth).toMatch(/^Bearer at_/);

    // The grant at rest holds no token, and the audit trail names events only.
    const token = env.mock.apiCalls.at(-1)!.auth!.slice(7);
    const stored = JSON.stringify(await env.store.getGrant(alice, "testapi"));
    expect(stored).not.toContain(token);
    const audit = JSON.stringify(await env.store.listAudit(alice, 50));
    expect(audit).toContain("tool_call");
    expect(audit).not.toContain(token);
    expect(audit).not.toContain("hello");
  });

  it("refuses a callback with a wrong state", async () => {
    env = await makeApiEnv();
    const begun = await env.connector.beginSignIn({ principal: alice, appId: "testapi" });
    const h = { "x-user": header(alice) };
    const start = await env.handlers.start(new Request(begun.startUrl, { headers: h }));
    const cookie = (start.headers.get("set-cookie") ?? "").split(";")[0]!;
    const authorize = await fetch(start.headers.get("location")!, { redirect: "manual" });
    const back = new URL(authorize.headers.get("location")!);
    back.searchParams.set("state", "forged");
    const cb = await env.handlers.callback(new Request(back, { headers: { ...h, cookie } }));
    expect(cb.status).not.toBe(200);
    expect(await env.connector.listConnected(alice)).toEqual([]);
  });

  it("refreshes once for many concurrent callers (lease and compare-and-set)", async () => {
    env = await makeApiEnv();
    await connect(env);
    env.now.t += 3_700_000;
    env.mock.tokenDelayMs = 120;
    const tokens = await Promise.all(Array.from({ length: 6 }, () => env.connector.getAccessToken(alice, "testapi")));
    expect(env.mock.tokenCalls.filter((c) => c.grant === "refresh_token")).toHaveLength(1);
    expect(new Set(tokens.map((t) => t.token)).size).toBe(1);
    expect(env.mock.accepts(tokens[0]!.token)).toBe(true);
  });

  it("queues revocation before deleting and revokes at the provider", async () => {
    env = await makeApiEnv();
    await connect(env);
    env.mock.failRevoke = true;
    await env.connector.disconnect(alice, "testapi");
    expect(await env.connector.listConnected(alice)).toEqual([]);
    expect(await env.connector.getAccessToken(alice, "testapi").catch((e) => e.name)).toBe("AuthorizationRequiredError");
    env.mock.failRevoke = false;
    env.now.t += 10 * 60_000;
    const done = await env.connector.processRevocations();
    expect(done.done).toBeGreaterThan(0);
    expect(env.mock.revoked.length).toBeGreaterThan(0);
  });
});

describe("what an API call may reach", () => {
  it("stays on the pinned origin: a builder that names another host or an absolute path fails", async () => {
    env = await makeApiEnv();
    await connect(env);
    for (const how of ["origin", "double_slash", "absolute"]) {
      const r = await ok(env, "wander", { how });
      expect(r).toMatchObject({ status: "error", code: expect.stringMatching(/^(origin_not_allowed|request_invalid)$/) });
    }
    expect(env.mock.apiCalls.filter((c) => c.path.startsWith("/x") || c.path === "/api/echo")).toHaveLength(0);
  });

  it("caps what it reads and what it returns, and never shows the provider's error text", async () => {
    env = await makeApiEnv();
    await connect(env);
    const big = await ok(env, "big");
    expect(big).toMatchObject({ status: "error" });
    const long = await ok(env, "long");
    expect(long.status).toBe("ok");
    if (long.status === "ok") {
      expect(JSON.stringify(long.result).length).toBeLessThanOrEqual(61_000);
      expect(long.truncated).toBe(true);
    }
    const limited = await ok(env, "limited");
    expect(limited).toMatchObject({ status: "error", retryable: true });
    // A rejected token (the provider forgets it) leads back to sign-in without leaking its message.
    env.mock.clients.delete(HOST_CLIENT.id);
    env.now.t += 3_700_000;
    const after = JSON.stringify(await ok(env, "ping"));
    expect(after).not.toContain("secret detail");
  });
});

describe("API-key apps", () => {
  it("takes the key on the connector's own page, seals it, and never via chat", async () => {
    env = await makeApiEnv();
    const begun = await env.connector.beginSignIn({ principal: alice, appId: "keyapi" });
    // No session, no key page.
    const anon = await env.handlers.start(new Request(begun.startUrl));
    expect(anon.status).toBe(401);
    const bad = await postForm(env, alice, begun.startUrl, { key: "x" }, env.handlers.start);
    expect(bad.status).toBe(400);
    const done = await postForm(env, alice, begun.startUrl, { key: "good-key-123456" }, env.handlers.start);
    expect(done.status).toBe(200);
    expect(await done.text()).not.toContain("good-key-123456");
    const r = await env.connector.call(alice, { app: "keyapi", tool: "ping" });
    expect(r.status).toBe("ok");
    expect(env.mock.apiCalls.at(-1)!.auth).toBe("key:good-key-123456");
    expect(JSON.stringify(await env.store.getGrant(alice, "keyapi"))).not.toContain("good-key-123456");
    // Someone else's session can't submit the key for this sign-in.
    const b2 = await env.connector.beginSignIn({ principal: alice, appId: "keyapi" });
    const other = await postForm(env, bob, b2.startUrl, { key: "good-key-123456" }, env.handlers.start);
    expect(other.status).toBe(403);
  });
});

describe("the same code on Postgres", () => {
  it("signs in and calls through PGlite", async () => {
    const pg = await makePglite();
    try {
      env = await makeApiEnv({ store: pg.store });
      await connect(env);
      expect((await ok(env, "ping")).status).toBe("ok");
    } finally {
      await pg.close();
    }
  });
});
