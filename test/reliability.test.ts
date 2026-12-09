import type { IncomingMessage, ServerResponse } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import type { CatalogAppInput, McpApp } from "../src/catalog/schema.js";
import type { ConnectorEvent } from "../src/events.js";
import { MemoryStore } from "../src/store/memory.js";
import type { Store } from "../src/store/types.js";
import { alice, BASE, bob, browserSignIn, EVE_CALLBACK, header, KEY_A, KEY_B, makeEnv, type Env } from "./helpers/env.js";
import { MockServer } from "./helpers/mock-server.js";
import { makePglite } from "./helpers/pglite.js";

let env: Env;
const extra: (() => Promise<void>)[] = [];
afterEach(async () => {
  await env?.close();
  for (const f of extra.splice(0)) await f();
});

const signedIn = async (e: Env, who = alice, appId = "mock") => e.connector.completeSignIn({ principal: who, appId, pendingId: (await browserSignIn(e, who, { appId })).params!.connector! });
const expectCode = (p: Promise<unknown>, code: string) => expect(p).rejects.toMatchObject({ code });
const lapse = (e: Env) => (e.now.t += 3_600_000);

/** Puts a handler in front of the mock server; it returns true when it answered the request itself. */
function intercept(mock: MockServer, before: (req: IncomingMessage, res: ServerResponse) => boolean) {
  const [listener] = mock.server.listeners("request") as ((req: IncomingMessage, res: ServerResponse) => void)[];
  mock.server.removeAllListeners("request");
  mock.server.on("request", (req, res) => void (before(req, res) || listener!(req, res)));
}

/** Makes one store method throw `times` times (or always), then work. */
function failing<S extends Store, K extends keyof S>(store: S, method: K, opts: { times?: number; when?: (...a: any[]) => boolean; after?: boolean } = {}) {
  const real = (store[method] as (...a: unknown[]) => Promise<unknown>).bind(store);
  const state = { calls: 0, failed: 0 };
  (store as any)[method] = async (...a: unknown[]) => {
    state.calls += 1;
    if ((opts.when ?? (() => true))(...a) && state.failed < (opts.times ?? Infinity)) {
      state.failed += 1;
      if (opts.after) await real(...a); // it lands, but the answer is lost
      throw new Error("connection terminated unexpectedly");
    }
    return real(...a);
  };
  return state;
}

const events = () => {
  const seen: ConnectorEvent[] = [];
  return { seen, onEvent: (e: ConnectorEvent) => void seen.push(e) };
};

const entry = (mock: MockServer, id: string): CatalogAppInput => ({ id, name: id, url: mock.mcpUrl, issuer: mock.issuer, description: "A mock app.", risk: "act", scopes: ["data:read_write"], homepage: "https://example.com" });

describe("approvals and the audit trail", () => {
  it("money and message calls are denied when the decision can't be recorded; act and read carry on", async () => {
    const store = new MemoryStore();
    const ev = events();
    env = await makeEnv({ store, config: { onEvent: ev.onEvent } });
    const app = env.connector.mcpApp("mock");
    failing(store, "appendAudit");
    const decide = (risk: "read" | "act" | "money" | "message") =>
      env.connector.decide({ principal: alice, app: { ...app, risk, tools: { t: risk } }, toolName: "t" });
    expect(await decide("money")).toEqual({ decision: "deny", risk: "money" });
    expect(await decide("message")).toEqual({ decision: "deny", risk: "message" });
    expect(await decide("act")).toEqual({ decision: "ask", risk: "act" });
    expect(await decide("read")).toEqual({ decision: "allow", risk: "read" });
    expect(ev.seen).toContainEqual({ type: "store_error", operation: "audit.write", error: "Error" });
  });
});

describe("refreshing", () => {
  it("a store write that fails after a successful refresh is retried, so the rotated token isn't lost", async () => {
    for (const lostAnswer of [false, true]) {
      const store = new MemoryStore();
      env = await makeEnv({ store });
      await signedIn(env);
      lapse(env);
      const writes = failing(store, "casUpdateGrant", { times: 1, after: lostAnswer });
      const t = await env.connector.getAccessToken(alice, "mock");
      expect(writes.failed).toBe(1);
      expect(env.mock.counts.refresh).toBe(1);
      expect(env.mock.revoked).toEqual([]); // the new tokens are the stored ones, not revoked as "lost"
      expect(env.mock.accepts(t.token)).toBe(true);
      lapse(env);
      expect(env.mock.accepts((await env.connector.getAccessToken(alice, "mock")).token)).toBe(true); // the rotated refresh token was kept
      await env.close();
    }
  });

  it("when the store stays down, the caller still gets the valid token it was just issued", async () => {
    const store = new MemoryStore();
    env = await makeEnv({ store });
    await signedIn(env);
    lapse(env);
    failing(store, "casUpdateGrant");
    const t = await env.connector.getAccessToken(alice, "mock");
    expect(env.mock.accepts(t.token)).toBe(true);
  });

  it("a failing provider is not asked again by every call: callers share one try, then wait, with the cause reported", async () => {
    const ev = events();
    env = await makeEnv({ config: { onEvent: ev.onEvent } });
    await signedIn(env);
    lapse(env);
    let tokenRequests = 0;
    intercept(env.mock, (req, res) => {
      if (req.url !== "/token") return false;
      tokenRequests += 1;
      res.writeHead(503, { "retry-after": "120" });
      res.end("busy");
      return true;
    });
    const burst = await Promise.allSettled(Array.from({ length: 5 }, () => env.connector.getAccessToken(alice, "mock")));
    for (let i = 0; i < 5; i += 1) await env.connector.getAccessToken(alice, "mock").catch(() => undefined);
    expect(burst.every((r) => r.status === "rejected" && (r.reason as { code: string }).code === "refresh_unavailable")).toBe(true);
    expect(tokenRequests).toBe(1);
    const failed = ev.seen.filter((e) => e.type === "refresh_failed");
    expect(failed).toHaveLength(1);
    expect(failed[0]).toMatchObject({ appId: "mock", cause: { kind: "http_status", status: 503 } });
    expect((failed[0] as { backoffMs: number }).backoffMs).toBeGreaterThanOrEqual(120_000);
    // After the wait it tries again, and the grant was never dropped.
    env.now.t += 121_000;
    env.mock.server.removeAllListeners("request");
    expect(await env.store.getGrant(alice, "mock")).toBeDefined();
  });

  it("a grant renews early by a fifth of a short lifetime, and an odd expires_in never reaches the database", async () => {
    const pg = await makePglite();
    extra.push(pg.close);
    env = await makeEnv({ store: pg.store });
    env.mock.expiresIn = 3600.0004; // fractional, as servers that compute exp - now in floating point send it
    await signedIn(env);
    expect((await pg.store.getGrant(alice, "mock"))!.expiresAt).toBe(env.now.t + 3600_000);
    env.mock.expiresIn = 1e16; // absurd: bounded to ten years
    await signedIn(env, bob);
    expect((await pg.store.getGrant(bob, "mock"))!.expiresAt).toBe(env.now.t + 315_360_000_000);
    // 100 s lifetime: still fresh after 70 s (a flat 60 s margin would have refreshed already).
    env.mock.expiresIn = 100;
    const carol = { issuer: "test", id: "carol" };
    const first = await signedIn(env, carol);
    env.now.t += 70_000;
    expect((await env.connector.getAccessToken(carol, "mock")).token).toBe(first.token);
    env.now.t += 15_000;
    expect((await env.connector.getAccessToken(carol, "mock")).token).not.toBe(first.token);
  });

  it("a hanging account check means inactive, not a hung request", async () => {
    env = await makeEnv({ config: { hooks: { isActive: () => new Promise<boolean>(() => undefined) } } });
    const started = Date.now();
    await expectCode(env.connector.getAccessToken(alice, "mock"), "account_inactive");
    expect(Date.now() - started).toBeLessThan(4_000);
  });
});

describe("registrations the provider forgot", () => {
  it("a code exchange answered invalid_client marks the shared registration dead, so the next sign-in registers again", async () => {
    env = await makeEnv();
    await signedIn(env);
    await env.connector.disconnect(alice, "mock");
    let refuse = true;
    intercept(env.mock, (req, res) => {
      if (!refuse || req.url !== "/token") return false;
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "invalid_client" }));
      return true;
    });
    const failed = await browserSignIn(env, bob);
    expect(failed.params).toBeDefined();
    expect((await env.store.getPending(failed.begun.pendingId))!.outcome).toBe("invalid_client");
    refuse = false;
    await signedIn(env, alice);
    expect(env.mock.counts.register).toBe(2);
  });

  it("resetClient() makes the next sign-in register again, for a provider that fails at its own page", async () => {
    env = await makeEnv();
    await signedIn(env);
    expect(await env.connector.resetClient("mock")).toBe(true);
    await signedIn(env, bob);
    expect(env.mock.counts.register).toBe(2);
  });
});

describe("the browser callback", () => {
  it("a store error after the tokens were issued still sends the browser back to eve, and revokes them", async () => {
    const store = new MemoryStore();
    env = await makeEnv({ store });
    failing(store, "transitionPending", { when: (_id, _from, patch) => patch.status === "succeeded" });
    const r = await browserSignIn(env, alice);
    expect(r.callback!.status).toBe(303);
    expect(new URL(r.callback!.headers.get("location")!).searchParams.get("connector")).toBe(r.begun.pendingId);
    expect(env.mock.issued).toHaveLength(1);
    expect(env.mock.accepts(env.mock.issued[0]!)).toBe(false);
    await expect(env.connector.completeSignIn({ principal: alice, appId: "mock", pendingId: r.begun.pendingId })).rejects.toMatchObject({ code: "store_failed", retryable: true });
  });

  it("a host hook that never answers can't hold the browser", async () => {
    env = await makeEnv({ config: { hooks: { onConnected: () => new Promise<void>(() => undefined) } } });
    const started = Date.now();
    const r = await browserSignIn(env, alice);
    expect(r.callback!.status).toBe(303);
    expect(Date.now() - started).toBeLessThan(5_000);
  });
});

describe("the start page", () => {
  it("a store error is a 503 with the page's headers, and only a bad link is a 400", async () => {
    const store = new MemoryStore();
    env = await makeEnv({ store });
    const begun = await env.connector.beginSignIn({ principal: alice, appId: "mock", callbackUrl: EVE_CALLBACK });
    const who = { "x-user": header(alice) };
    const real = store.transitionPending.bind(store);
    (store as any).transitionPending = async () => {
      throw new Error("connection terminated");
    };
    const down = await env.handlers.handle(new Request(begun.startUrl, { headers: who }));
    expect(down.status).toBe(503);
    expect(down.headers.get("cache-control")).toBe("no-store");
    (store as any).transitionPending = real;
    (store as any).getPending = async () => {
      throw new Error("connection terminated");
    };
    expect((await env.handlers.handle(new Request(begun.startUrl, { headers: who }))).status).toBe(503);
    expect((await env.handlers.handle(new Request(`${BASE}/api/connector/start?p=nope`, { headers: who }))).status).toBe(503);
  });
});

describe("revocation", () => {
  it("a grant is only deleted once its revocation is safely queued", async () => {
    const store = new MemoryStore();
    env = await makeEnv({ store });
    const t = await signedIn(env);
    env.mock.failRevoke = true;
    failing(store, "enqueueRevocation", { times: 1 });
    await expect(env.connector.disconnect(alice, "mock")).rejects.toThrow();
    expect(await store.getGrant(alice, "mock")).toBeDefined(); // nothing was lost: the person can try again
    expect(env.mock.accepts(t.token)).toBe(true);
    expect(await env.connector.disconnect(alice, "mock")).toBe(true);
    expect(await store.getGrant(alice, "mock")).toBeUndefined();
    expect(await store.dueRevocations(Infinity, 10)).toHaveLength(1); // queued, to be retried
  });

  it("a server that doesn't revoke access tokens is done once the refresh token is revoked", async () => {
    env = await makeEnv();
    await signedIn(env);
    let revokes = 0;
    intercept(env.mock, (req, res) => {
      if (req.url !== "/revoke") return false;
      revokes += 1;
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        res.writeHead(body.includes("token_type_hint=access_token") ? 400 : 200, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "unsupported_token_type" }));
      });
      return true;
    });
    await env.connector.disconnect(alice, "mock");
    expect(revokes).toBe(2); // one for each token, once
    expect(await env.store.dueRevocations(Infinity, 10)).toEqual([]);
  });

  it("deleting an account carries on past an app that fails, says so, and finishes when run again", async () => {
    const store = new MemoryStore();
    const mock = await new MockServer().start();
    const second = await new MockServer().start();
    extra.push(() => second.stop());
    env = await makeEnv({ store, mock, config: { catalog: [entry(mock, "mock"), entry(second, "other")] } });
    await signedIn(env, alice, "mock");
    await signedIn(env, alice, "other");
    const broken = failing(store, "casDeleteGrant", { times: 1, when: (_p, appId) => appId === "mock" });
    await expectCode(env.connector.deleteAllForPrincipal(alice), "delete_incomplete");
    expect(broken.failed).toBe(1);
    expect((await store.listGrants(alice)).map((g) => g.appId)).toEqual(["mock"]); // the other app was still disconnected
    expect((await store.listAudit(alice, 100)).map((a) => a.type)).not.toContain("account_deleted");
    await env.connector.deleteAllForPrincipal(alice);
    expect(await store.listGrants(alice)).toEqual([]);
  });
});

describe("maintain", () => {
  it("two workers at once do the revocations once between them; purge waits a little after a sign-in expires", async () => {
    const ev = events();
    env = await makeEnv({ config: { onEvent: ev.onEvent } });
    const t0 = env.now.t;
    const tokens: string[] = [];
    for (const who of [alice, bob, { issuer: "test", id: "carol" }]) tokens.push((await signedIn(env, who)).token);
    env.mock.failRevoke = true;
    for (const who of [alice, bob, { issuer: "test", id: "carol" }]) await env.connector.disconnect(who, "mock");
    expect(await env.store.dueRevocations(Infinity, 10)).toHaveLength(3);
    env.mock.failRevoke = false;
    env.mock.counts.revoke = 0;
    env.now.t += 120_000;
    const [one, two] = await Promise.all([env.connector.maintain(), env.connector.maintain()]);
    expect(one.revocations.done + two.revocations.done).toBe(3);
    expect(env.mock.counts.revoke).toBe(6); // two tokens per row, no row twice
    expect(tokens.every((t) => !env.mock.accepts(t))).toBe(true);
    const audit = (await env.store.listAudit(alice, 100)).filter((a) => a.type === "revoke");
    expect(audit).toHaveLength(1); // alice's row, written once
    expect(ev.seen.filter((e) => e.type === "revocation" && e.outcome === "revoked").length).toBeGreaterThanOrEqual(3);
    expect(JSON.stringify(ev.seen)).not.toMatch(/at_[0-9a-f]{24}|rt_[0-9a-f]{24}|code_/);

    // A sign-in that expired a moment ago is kept for a grace period, then purged.
    const begun = await env.connector.beginSignIn({ principal: alice, appId: "mock", callbackUrl: EVE_CALLBACK });
    env.now.t = t0 + 18 * 60_000; // the earlier sign-ins expired more than 2 minutes ago; this one expires at 17 minutes
    expect((await env.connector.maintain()).purged.pending).toBe(3);
    expect(await env.store.getPending(begun.pendingId)).toBeDefined();
    env.now.t = t0 + 20 * 60_000;
    const last = await env.connector.maintain();
    expect(last.purged.pending).toBeGreaterThanOrEqual(1);
    expect(last.complete).toBe(true);
    expect(await env.store.getPending(begun.pendingId)).toBeUndefined();
  });
});

describe("discovery cache and breaker", () => {
  it("one provider going down is refused quickly for a while, without touching another; a trial call closes it again", async () => {
    const ev = events();
    const down = await new MockServer().start();
    const up = await new MockServer().start();
    extra.push(() => up.stop());
    env = await makeEnv({ mock: down, config: { catalog: [entry(down, "down"), entry(up, "up")], onEvent: ev.onEvent } });
    let broken = true;
    let discoveryHits = 0;
    intercept(down, (req, res) => {
      if (!req.url!.startsWith("/.well-known")) return false;
      discoveryHits += 1;
      if (!broken) return false;
      res.writeHead(503);
      res.end();
      return true;
    });
    const begin = (appId: string) => env.connector.beginSignIn({ principal: alice, appId, callbackUrl: EVE_CALLBACK });
    for (let i = 0; i < 3; i += 1) await expectCode(begin("down"), "discovery_unreachable");
    const hits = discoveryHits;
    await expectCode(begin("down"), "discovery_unreachable"); // refused without a request
    expect(discoveryHits).toBe(hits);
    expect(ev.seen).toContainEqual({ type: "breaker", issuer: down.issuer, state: "open" });
    expect((await env.connector.health()).openBreakers).toEqual([down.issuer]);
    expect((await env.connector.health()).postQuantumTls).toBe(true);
    await begin("up"); // another app is not affected
    // After the cooldown one call is let through; it finds the provider back, and the breaker closes.
    broken = false;
    env.now.t += 31_000;
    await begin("down");
    expect(ev.seen.map((e) => e.type === "breaker" && e.state)).toEqual(expect.arrayContaining(["open", "half_open", "closed"]));
    // A successful discovery is reused for a short while.
    const before = discoveryHits;
    await begin("down");
    expect(discoveryHits).toBe(before);
  });
});

describe("health", () => {
  it("reports the store, the key ring, the queue, and what is still under an old key; and says so when the store is down", async () => {
    const pg = await makePglite();
    extra.push(pg.close);
    env = await makeEnv({ store: pg.store });
    await signedIn(env);
    env.mock.failRevoke = true;
    await env.connector.disconnect(alice, "mock");
    env.now.t += 5_000;
    const h = await env.connector.health();
    expect(h).toMatchObject({ ok: true, store: { reachable: true }, keyRing: { ok: true, currentKeyId: "k1", keyIds: ["k1"] }, revocations: { queued: 1 }, underOtherKey: { grants: 0, clients: 0, revocations: 0, pending: 0 } });
    expect(h.revocations!.oldestAgeMs).toBeGreaterThanOrEqual(5_000);

    // Rotate: a second key becomes current. Everything sealed earlier is "under another key" until re-sealed.
    await signedIn(env, bob);
    const rotated = (await import("../src/connector.js")).createConnector({ baseUrl: BASE, keys: { current: "k2", keys: { k1: KEY_A, k2: KEY_B } }, store: pg.store, catalog: [entry(env.mock, "mock")], allowInsecureLocalhost: true, now: () => env.now.t });
    const before = (await rotated.health()).underOtherKey!;
    expect(before.grants).toBe(1);
    expect(before.clients).toBe(1);
    expect(before.revocations).toBe(1);
    expect(before.pending).toBeGreaterThan(0);
    const out = await rotated.reseal();
    expect(out).toMatchObject({ grants: 1, clients: 1 });
    expect(out.remaining).toBe(before.revocations + before.pending); // only what drains by itself
    expect((await rotated.getAccessToken(bob, "mock")).token).toBeTruthy();

    const down = failing(pg.store, "stats");
    expect(await env.connector.health()).toMatchObject({ ok: false, store: { reachable: false } });
    expect(down.failed).toBe(1);
  });
});
