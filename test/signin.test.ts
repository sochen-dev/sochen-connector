import { afterEach, describe, expect, it } from "vitest";
import { clientKeyOf } from "../src/oauth/flow.js";
import { AuthorizationRequiredError } from "../src/types.js";
import { makePglite } from "./helpers/pglite.js";
import { alice, BASE, bob, browserSignIn, EVE_CALLBACK, header, makeEnv, type Env } from "./helpers/env.js";

let env: Env;
afterEach(async () => env?.close());

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const signedIn = async (e: Env, who = alice) => (await e.connector.completeSignIn({ principal: who, appId: "mock", pendingId: (await browserSignIn(e, who)).params!.connector! }));

const expectCode = (p: Promise<unknown>, code: string) => expect(p).rejects.toMatchObject({ code });

describe("sign-in against a local mock authorization server and MCP server", () => {
  it("discovers, registers, runs PKCE, exchanges, and hands eve only an opaque pending id", async () => {
    env = await makeEnv();
    const r = await browserSignIn(env, alice);
    // eve's challenge is the connector's own page, never the authorization server's URL.
    expect(r.begun.startUrl.startsWith(`${BASE}/api/connector/start?p=`)).toBe(true);
    // The callback redirects to eve's stored URL with only the pending id: no code, no state.
    const loc = new URL(r.callback!.headers.get("location")!);
    expect(`${loc.origin}${loc.pathname}`).toBe(EVE_CALLBACK);
    expect([...loc.searchParams.keys()]).toEqual(["connector"]);
    // What the authorization server was sent.
    const q = env.mock.lastAuthorize!;
    expect(q.get("code_challenge_method")).toBe("S256");
    expect(q.get("resource")).toBe(env.mock.mcpUrl);
    expect(q.get("redirect_uri")).toBe(`${BASE}/api/connector/callback`);
    expect(q.get("scope")).toBe("data:read_write");
    expect(env.mock.counts.register).toBe(1);
    expect(env.mock.lastTokenBody!.get("resource")).toBe(env.mock.mcpUrl);

    const token = await env.connector.completeSignIn({ principal: alice, appId: "mock", pendingId: r.params!.connector! });
    expect(env.mock.accepts(token.token)).toBe(true);
    const mcp = await fetch(env.mock.mcpUrl, { method: "POST", headers: { authorization: `Bearer ${token.token}` } });
    expect(mcp.status).toBe(200);
    expect(env.connected).toEqual(["alice"]);

    // A second person reuses the shared registration.
    await browserSignIn(env, bob);
    expect(env.mock.counts.register).toBe(1);
    // The audit trail names events and never holds a token or a code.
    const audit = JSON.stringify(await env.store.listAudit(alice, 50));
    expect(audit).toContain("signin_completed");
    expect(audit).not.toContain(token.token);
  });

  it("refreshes with rotation, once for many concurrent callers", async () => {
    env = await makeEnv();
    const r = await browserSignIn(env, alice);
    const first = await env.connector.completeSignIn({ principal: alice, appId: "mock", pendingId: r.params!.connector! });
    expect(env.mock.counts.refresh).toBe(0);
    env.now.t += 3_600_000; // the access token has lapsed
    env.mock.tokenDelayMs = 150;
    const tokens = await Promise.all(Array.from({ length: 8 }, () => env.connector.getAccessToken(alice, "mock")));
    expect(env.mock.counts.refresh).toBe(1);
    expect(new Set(tokens.map((t) => t.token)).size).toBe(1);
    expect(tokens[0]!.token).not.toBe(first.token);
    // The rotated refresh token keeps working on the next lapse.
    env.now.t += 3_600_000;
    env.mock.tokenDelayMs = 0;
    const again = await env.connector.getAccessToken(alice, "mock");
    expect(env.mock.counts.refresh).toBe(2);
    expect(env.mock.accepts(again.token)).toBe(true);
  });

  it("a refresh and a delete at the same time never bring the grant back (lease and compare-and-set)", async () => {
    env = await makeEnv();
    const r = await browserSignIn(env, alice);
    await env.connector.completeSignIn({ principal: alice, appId: "mock", pendingId: r.params!.connector! });
    env.now.t += 3_600_000;
    env.mock.tokenDelayMs = 300;
    const refresh = env.connector.getAccessToken(alice, "mock").then(() => "refreshed", (e) => e);
    await new Promise((res) => setTimeout(res, 80)); // the refresh holds the lease and is waiting on the server
    const deleted = await env.connector.disconnect(alice, "mock");
    await refresh;
    expect(deleted).toBe(true);
    expect(await env.store.getGrant(alice, "mock")).toBeUndefined();
    await expect(env.connector.getAccessToken(alice, "mock")).rejects.toBeInstanceOf(AuthorizationRequiredError);
    expect(env.mock.counts.revoke).toBeGreaterThan(0);
  });

  it("a refresh the server rejects (invalid_grant) deletes the grant and asks to sign in again", async () => {
    env = await makeEnv();
    const r = await browserSignIn(env, alice);
    await env.connector.completeSignIn({ principal: alice, appId: "mock", pendingId: r.params!.connector! });
    env.mock.revokeAllRefresh();
    env.now.t += 3_600_000;
    await expect(env.connector.getAccessToken(alice, "mock")).rejects.toBeInstanceOf(AuthorizationRequiredError);
    expect(await env.store.getGrant(alice, "mock")).toBeUndefined();
    expect((await env.store.listAudit(alice, 50)).map((a) => a.type)).toContain("grant_expired");
  });

  it("invalidate() (eve's evict) makes the next use refresh", async () => {
    env = await makeEnv();
    const r = await browserSignIn(env, alice);
    const t1 = await env.connector.completeSignIn({ principal: alice, appId: "mock", pendingId: r.params!.connector! });
    await env.connector.invalidate(alice, "mock");
    const t2 = await env.connector.getAccessToken(alice, "mock");
    expect(t2.token).not.toBe(t1.token);
    expect(env.mock.counts.refresh).toBe(1);
  });

  it("disconnect deletes locally, revokes both tokens, and queues a retry when the server is down", async () => {
    env = await makeEnv();
    const r = await browserSignIn(env, alice);
    const t = await env.connector.completeSignIn({ principal: alice, appId: "mock", pendingId: r.params!.connector! });
    env.mock.failRevoke = true;
    expect(await env.connector.disconnect(alice, "mock")).toBe(true);
    expect(await env.store.getGrant(alice, "mock")).toBeUndefined();
    expect(env.mock.accepts(t.token)).toBe(true); // not revoked yet
    env.mock.failRevoke = false;
    env.now.t += 120_000;
    expect(await env.connector.processRevocations()).toMatchObject({ done: 1 });
    expect(env.mock.accepts(t.token)).toBe(false);
    expect(env.mock.revoked.length).toBeGreaterThanOrEqual(2);
  });

  it("deleteAllForPrincipal removes grants and pending sign-ins for that person only", async () => {
    env = await makeEnv();
    await browserSignIn(env, alice);
    await browserSignIn(env, bob);
    await env.connector.beginSignIn({ principal: alice, appId: "mock", callbackUrl: EVE_CALLBACK });
    await env.connector.deleteAllForPrincipal(alice);
    expect(await env.connector.listConnected(alice)).toEqual([]);
    expect(await env.connector.listConnected(bob)).toHaveLength(1);
    expect(await env.store.countPendingSince(alice, 0)).toBe(0);
  });

  it("an inactive account gets no token", async () => {
    let active = true;
    env = await makeEnv({ config: { hooks: { isActive: () => active } } });
    const r = await browserSignIn(env, alice);
    await env.connector.completeSignIn({ principal: alice, appId: "mock", pendingId: r.params!.connector! });
    active = false;
    await expectCode(env.connector.getAccessToken(alice, "mock"), "account_inactive");
  });
});

describe("A1: whoever is in the browser must be the person who started it", () => {
  it("rejects a different signed-in person at /start, without ever contacting the authorization server", async () => {
    env = await makeEnv();
    const r = await browserSignIn(env, alice, { as: bob });
    expect(r.start.status).toBe(403);
    expect(env.mock.counts.authorize).toBe(0);
  });

  it("rejects a different person at the callback and writes no grant", async () => {
    env = await makeEnv();
    const begun = await env.connector.beginSignIn({ principal: alice, appId: "mock", callbackUrl: EVE_CALLBACK });
    const start = await env.handlers.start(new Request(begun.startUrl, { headers: { "x-user": header(alice) } }));
    const cookie = start.headers.get("set-cookie")!.split(";")[0]!;
    const back = (await fetch(start.headers.get("location")!, { redirect: "manual" })).headers.get("location")!;
    const cb = await env.handlers.callback(new Request(back, { headers: { "x-user": header(bob), cookie } }));
    const pendingId = new URL(cb.headers.get("location")!).searchParams.get("connector")!;
    await expectCode(env.connector.completeSignIn({ principal: alice, appId: "mock", pendingId }), "principal_mismatch");
    expect(env.mock.counts.codeExchange).toBe(0);
    expect(await env.store.getGrant(alice, "mock")).toBeUndefined();
    expect(await env.store.getGrant(bob, "mock")).toBeUndefined();
  });

  it("requires the browser's nonce cookie at the callback", async () => {
    env = await makeEnv();
    const r = await browserSignIn(env, alice, { cookie: null });
    await expectCode(env.connector.completeSignIn({ principal: alice, appId: "mock", pendingId: r.params!.connector! }), "browser_mismatch");
    expect(env.mock.counts.codeExchange).toBe(0);
  });

  it("with no session in the browser, asks for confirmation; the Continue POST needs the same browser", async () => {
    env = await makeEnv();
    const begun = await env.connector.beginSignIn({ principal: alice, appId: "mock", callbackUrl: EVE_CALLBACK });
    const page = await env.handlers.start(new Request(begun.startUrl));
    expect(page.status).toBe(200);
    expect(page.headers.get("cache-control")).toBe("no-store");
    expect(page.headers.get("referrer-policy")).toBe("no-referrer");
    expect(page.headers.get("x-frame-options")).toBe("DENY");
    const html = await page.text();
    expect(html).toContain("alice@test");
    expect(html).toContain("Mock App");
    expect(env.mock.counts.authorize).toBe(0);
    const cookie = page.headers.get("set-cookie")!.split(";")[0]!;
    const nonce = /name="n" value="([^"]+)"/.exec(html)![1]!;
    const post = (init: RequestInit) => env.handlers.start(new Request(begun.startUrl, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", ...(init.headers as object) }, body: init.body }));
    // A cross-site form can't send the cookie; the wrong nonce fails; a foreign Origin fails.
    expect((await post({ body: `n=${nonce}` })).status).toBe(403);
    expect((await post({ body: "n=wrong", headers: { cookie } })).status).toBe(403);
    expect((await post({ body: `n=${nonce}`, headers: { cookie, origin: "https://evil.example" } })).status).toBe(403);
    expect((await post({ body: `n=${nonce}${"x".repeat(3000)}`, headers: { cookie } })).status).toBe(403); // body over the 2 KB cap
    // A link-preview bot opening the page (its own cookie jar) binds nothing: the person's visit and Continue still work.
    const bot = await env.handlers.start(new Request(begun.startUrl));
    expect(bot.status).toBe(200);
    const botNonce = /name="n" value="([^"]+)"/.exec(await bot.text())![1]!;
    expect(botNonce).not.toBe(nonce);
    const ok = await post({ body: `n=${nonce}`, headers: { cookie } });
    expect(ok.status).toBe(303);
    expect(ok.headers.get("location")).toContain(env.mock.origin);
    // The whole way through: authorize, then the callback in the same browser, which still has no session.
    const back = (await fetch(ok.headers.get("location")!, { redirect: "manual" })).headers.get("location")!;
    const cb = await env.handlers.callback(new Request(back, { headers: { cookie } }));
    expect(cb.status).toBe(303);
    expect(cb.headers.get("set-cookie")).toContain("Max-Age=0"); // the nonce is cleared once used
    const pendingId = new URL(cb.headers.get("location")!).searchParams.get("connector")!;
    const token = await env.connector.completeSignIn({ principal: alice, appId: "mock", pendingId });
    expect(env.mock.accepts(token.token)).toBe(true);
    // First Continue wins: a second one (even with a valid cookie and nonce pair) is refused.
    expect((await post({ body: `n=${botNonce}`, headers: { cookie: `${cookie.split("=")[0]}=${botNonce}` } })).status).toBe(400);
    // Single use.
    expect((await env.handlers.start(new Request(begun.startUrl, { headers: { "x-user": header(alice) } }))).status).toBe(400);
  });
});

describe("sign-in confirmed on the start page", () => {
  const confirm = async (e: Env) => {
    const begun = await e.connector.beginSignIn({ principal: alice, appId: "mock", callbackUrl: EVE_CALLBACK });
    const page = await e.handlers.start(new Request(begun.startUrl));
    const cookie = page.headers.get("set-cookie")!.split(";")[0]!;
    const nonce = /name="n" value="([^"]+)"/.exec(await page.text())![1]!;
    const ok = await e.handlers.start(new Request(begun.startUrl, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", cookie }, body: `n=${nonce}` }));
    const back = (await fetch(ok.headers.get("location")!, { redirect: "manual" })).headers.get("location")!;
    return { begun, cookie, back };
  };

  it("at the callback, a person who is signed in to the host as someone else is still refused", async () => {
    env = await makeEnv();
    const { begun, cookie, back } = await confirm(env);
    const cb = await env.handlers.callback(new Request(back, { headers: { cookie, "x-user": header(bob) } }));
    const pendingId = new URL(cb.headers.get("location")!).searchParams.get("connector")!;
    await expectCode(env.connector.completeSignIn({ principal: alice, appId: "mock", pendingId }), "principal_mismatch");
    expect(pendingId).toBe(begun.pendingId);
    expect(env.mock.counts.codeExchange).toBe(0);
  });

  it("a sign-in that was started with a session is not accepted at a browser that has none", async () => {
    env = await makeEnv();
    const begun = await env.connector.beginSignIn({ principal: alice, appId: "mock", callbackUrl: EVE_CALLBACK });
    const start = await env.handlers.start(new Request(begun.startUrl, { headers: { "x-user": header(alice) } }));
    const back = (await fetch(start.headers.get("location")!, { redirect: "manual" })).headers.get("location")!;
    const cb = await env.handlers.callback(new Request(back, { headers: { cookie: start.headers.get("set-cookie")!.split(";")[0]! } }));
    await expectCode(env.connector.completeSignIn({ principal: alice, appId: "mock", pendingId: new URL(cb.headers.get("location")!).searchParams.get("connector")! }), "principal_mismatch");
    expect(env.mock.counts.codeExchange).toBe(0);
  });
});

describe("A2: the servers must match the catalog's pins", () => {
  const cases: [string, (e: Env) => void, string][] = [
    ["token endpoint on another origin", (e) => (e.mock.asOverrides.token_endpoint = "http://localhost:1/token"), "endpoint_origin"],
    ["authorization endpoint on another origin", (e) => (e.mock.asOverrides.authorization_endpoint = "https://evil.example/authorize"), "endpoint_origin"],
    ["issuer other than the pinned one", (e) => (e.mock.asOverrides.issuer = "https://evil.example"), "issuer_mismatch"],
    ["resource other than the catalog's", (e) => (e.mock.prmOverrides.resource = "https://other.example/mcp"), "resource_mismatch"],
    ["pinned issuer not advertised", (e) => (e.mock.prmOverrides.authorization_servers = ["https://evil.example"]), "issuer_not_advertised"],
    ["no S256", (e) => (e.mock.asOverrides.code_challenge_methods_supported = ["plain"]), "pkce_unsupported"],
    ["endpoint that is not https", (e) => (e.mock.asOverrides.registration_endpoint = "ftp://x/register"), "endpoint_not_https"],
  ];
  for (const [name, tweak, code] of cases) {
    it(`refuses ${name}`, async () => {
      env = await makeEnv();
      tweak(env);
      await expectCode(env.connector.beginSignIn({ principal: alice, appId: "mock", callbackUrl: EVE_CALLBACK }), code);
      expect(env.mock.counts.register).toBe(0);
    });
  }

  it("requires `iss` when the server advertises it, and it must match", async () => {
    env = await makeEnv();
    env.mock.issParam = false;
    const r = await browserSignIn(env, alice);
    await expectCode(env.connector.completeSignIn({ principal: alice, appId: "mock", pendingId: r.params!.connector! }), "iss_mismatch");
    expect(env.mock.counts.codeExchange).toBe(0);
  });

  it("refuses a grant wider than the requested scopes", async () => {
    env = await makeEnv();
    env.mock.grantedScope = "data:read_write admin";
    const r = await browserSignIn(env, alice);
    await expectCode(env.connector.completeSignIn({ principal: alice, appId: "mock", pendingId: r.params!.connector! }), "scope_mismatch");
    expect(await env.store.getGrant(alice, "mock")).toBeUndefined();
    // What the server issued is revoked, not just dropped.
    expect(env.mock.issued.every((t) => !env.mock.accepts(t))).toBe(true);
    expect(env.mock.issued).toHaveLength(1);
  });

  it("drift in the token endpoint at refresh time means signing in again", async () => {
    env = await makeEnv();
    const r = await browserSignIn(env, alice);
    await env.connector.completeSignIn({ principal: alice, appId: "mock", pendingId: r.params!.connector! });
    env.mock.asOverrides.token_endpoint = `${env.mock.origin}/token2`;
    env.now.t += 3_600_000;
    await expect(env.connector.getAccessToken(alice, "mock")).rejects.toBeInstanceOf(AuthorizationRequiredError);
    expect(env.mock.counts.refresh).toBe(0);
  });

  it("a grant is bound to the catalog URL and issuer: a changed catalog entry can't read it", async () => {
    env = await makeEnv();
    const r = await browserSignIn(env, alice);
    await env.connector.completeSignIn({ principal: alice, appId: "mock", pendingId: r.params!.connector! });
    const other = await makeEnv({ mock: env.mock, store: env.store, app: { url: `${env.mock.origin}/mcp?x=1`, resource: env.mock.mcpUrl } });
    await expect(other.connector.getAccessToken(alice, "mock")).rejects.toBeInstanceOf(AuthorizationRequiredError);
  });
});

describe("A4: eve's hook parameters are not trusted", () => {
  it("ignores forged parameters: only the stored outcome decides", async () => {
    env = await makeEnv();
    const begun = await env.connector.beginSignIn({ principal: alice, appId: "mock", callbackUrl: EVE_CALLBACK });
    // The sign-in never reached the callback. Someone with the hook URL claims it did.
    await expectCode(env.connector.completeSignIn({ principal: alice, appId: "mock", pendingId: begun.pendingId }), "not_completed");
    // Another person can't complete alice's sign-in with her pending id.
    const r = await browserSignIn(env, alice);
    await expectCode(env.connector.completeSignIn({ principal: bob, appId: "mock", pendingId: r.params!.connector! }), "pending_not_found");
    // A made-up id, or the id of the wrong app, finds nothing.
    await expectCode(env.connector.completeSignIn({ principal: alice, appId: "mock", pendingId: "forged" }), "pending_not_found");
    // A failed sign-in stays failed, whatever the hook is told.
    const denied = await env.connector.beginSignIn({ principal: alice, appId: "mock", callbackUrl: EVE_CALLBACK });
    const start = await env.handlers.start(new Request(denied.startUrl, { headers: { "x-user": header(alice) } }));
    const authorize = new URL(start.headers.get("location")!);
    const cb = new URL(`${BASE}/api/connector/callback`);
    cb.searchParams.set("state", authorize.searchParams.get("state")!);
    cb.searchParams.set("error", "access_denied");
    cb.searchParams.set("error_description", "<script>alert(1)</script>");
    const res = await env.handlers.callback(new Request(cb, { headers: { "x-user": header(alice), cookie: start.headers.get("set-cookie")!.split(";")[0]! } }));
    expect(new URL(res.headers.get("location")!).searchParams.get("error_description")).toBeNull();
    await expect(env.connector.completeSignIn({ principal: alice, appId: "mock", pendingId: denied.pendingId })).rejects.toMatchObject({ code: "access_denied", retryable: false });
  });
});

describe("state and callback URL", () => {
  it("state is single use", async () => {
    env = await makeEnv();
    const r = await browserSignIn(env, alice);
    const replay = await env.handlers.callback(new Request(r.back!, { headers: { "x-user": header(alice) } }));
    expect(replay.status).toBe(400);
    expect(replay.headers.get("location")).toBeNull();
    expect(env.mock.counts.codeExchange).toBe(1);
  });

  it("state expires after 15 minutes, with a static page and no redirect", async () => {
    env = await makeEnv();
    const begun = await env.connector.beginSignIn({ principal: alice, appId: "mock", callbackUrl: EVE_CALLBACK });
    const start = await env.handlers.start(new Request(begun.startUrl, { headers: { "x-user": header(alice) } }));
    const back = (await fetch(start.headers.get("location")!, { redirect: "manual" })).headers.get("location")!;
    env.now.t += 16 * 60_000;
    const res = await env.handlers.callback(new Request(back, { headers: { "x-user": header(alice), cookie: start.headers.get("set-cookie")!.split(";")[0]! } }));
    expect(res.status).toBe(400);
    expect(res.headers.get("location")).toBeNull();
    expect(await res.text()).not.toContain(new URL(back).searchParams.get("state")!);
    expect(env.mock.counts.codeExchange).toBe(0);
  });

  it("an unknown state gets a static page, not a redirect", async () => {
    env = await makeEnv();
    const res = await env.handlers.callback(new Request(`${BASE}/api/connector/callback?state=nope&code=x`));
    expect(res.status).toBe(400);
    expect(res.headers.get("location")).toBeNull();
  });

  it("refuses a callback URL on another origin, or outside eve's callback path", async () => {
    env = await makeEnv();
    const bad = ["https://evil.example/eve/v1/connections/x", `${BASE}.evil.example/eve/v1/connections/x`, "http://127.0.0.1:1/eve/v1/connections/x", "javascript:alert(1)", "not a url", `${BASE}/logout`];
    for (const callbackUrl of bad) {
      await expectCode(env.connector.beginSignIn({ principal: alice, appId: "mock", callbackUrl, callbackPathPrefix: "/eve/v1/connections/" }), "callback_invalid");
    }
  });

  it("one person using up their own limit does not stop anyone else from signing in", async () => {
    env = await makeEnv({ config: { limits: { pendingPerPrincipalPerHour: 2, pendingGlobalPerMinute: 4 } } });
    await env.connector.beginSignIn({ principal: alice, appId: "mock", callbackUrl: EVE_CALLBACK });
    await env.connector.beginSignIn({ principal: alice, appId: "mock", callbackUrl: EVE_CALLBACK });
    for (let i = 0; i < 10; i += 1) await expectCode(env.connector.beginSignIn({ principal: alice, appId: "mock", callbackUrl: EVE_CALLBACK }), "rate_limited");
    await env.connector.beginSignIn({ principal: bob, appId: "mock", callbackUrl: EVE_CALLBACK });
  });

  it("rate limits sign-in starts per person", async () => {
    env = await makeEnv({ config: { limits: { pendingPerPrincipalPerHour: 2 } } });
    await env.connector.beginSignIn({ principal: alice, appId: "mock", callbackUrl: EVE_CALLBACK });
    await env.connector.beginSignIn({ principal: alice, appId: "mock", callbackUrl: EVE_CALLBACK });
    await expectCode(env.connector.beginSignIn({ principal: alice, appId: "mock", callbackUrl: EVE_CALLBACK }), "rate_limited");
    await env.connector.beginSignIn({ principal: bob, appId: "mock", callbackUrl: EVE_CALLBACK });
  });
});

describe("refreshing and replacing grants", () => {
  it("a refresh that loses the compare-and-set queues revocation of the tokens it just got", async () => {
    env = await makeEnv();
    await signedIn(env);
    env.now.t += 3_600_000;
    env.mock.tokenDelayMs = 300;
    env.mock.failRevoke = true;
    const refresh = env.connector.getAccessToken(alice, "mock").then(() => "ok", (e) => e);
    await sleep(80);
    // The lease ran out and someone else took it (and let it go): the refresher's write must fail.
    await env.store.acquireLease(alice, "mock", "other", env.now.t + 60_000, 15_000);
    await env.store.releaseLease(alice, "mock", "other");
    await refresh;
    const fresh = env.mock.issued[1]!; // the tokens from the refresh that lost
    expect(env.mock.accepts(fresh)).toBe(true);
    expect((await env.store.dueRevocations(Infinity, 10)).length).toBeGreaterThan(0);
    env.mock.failRevoke = false;
    env.now.t += 3_600_000;
    await env.connector.processRevocations();
    expect(env.mock.accepts(fresh)).toBe(false);
  });

  it("a second sign-in for the same app replaces the grant and revokes the old tokens", async () => {
    env = await makeEnv();
    const first = await signedIn(env);
    const second = await signedIn(env);
    expect(second.token).not.toBe(first.token);
    expect(env.mock.accepts(first.token)).toBe(false);
    expect(env.mock.accepts(second.token)).toBe(true);
    expect((await env.store.getGrant(alice, "mock"))!.version).toBe(2);
    expect(await env.connector.listConnected(alice)).toHaveLength(1);
  });

  it("a sign-in that finishes after the account was deleted stores nothing and revokes what it got", async () => {
    env = await makeEnv();
    const begun = await env.connector.beginSignIn({ principal: alice, appId: "mock", callbackUrl: EVE_CALLBACK });
    const start = await env.handlers.start(new Request(begun.startUrl, { headers: { "x-user": header(alice) } }));
    const back = (await fetch(start.headers.get("location")!, { redirect: "manual" })).headers.get("location")!;
    env.mock.tokenDelayMs = 300;
    const callback = env.handlers.callback(new Request(back, { headers: { "x-user": header(alice), cookie: start.headers.get("set-cookie")!.split(";")[0]! } }));
    await sleep(100); // the code exchange is in flight
    await env.connector.deleteAllForPrincipal(alice);
    await callback;
    expect(await env.store.getGrant(alice, "mock")).toBeUndefined();
    expect(env.mock.issued).toHaveLength(1);
    expect(env.mock.accepts(env.mock.issued[0]!)).toBe(false);
    expect(env.connected).toEqual([]);
  });

  it("a refresh that fails on the app's metadata, not on a refusal, keeps the grant", async () => {
    env = await makeEnv();
    await signedIn(env);
    env.now.t += 3_600_000;
    env.mock.asOverrides.code_challenge_methods_supported = ["plain"];
    await expectCode(env.connector.getAccessToken(alice, "mock"), "refresh_unavailable");
    const kept = (await env.store.getGrant(alice, "mock"))!;
    expect(kept.leaseOwner).toBeNull();
    delete env.mock.asOverrides.code_challenge_methods_supported;
    env.now.t += 60_000; // this process waits a little before trying that grant again
    expect(env.mock.accepts((await env.connector.getAccessToken(alice, "mock")).token)).toBe(true);
    expect(env.mock.counts.refresh).toBe(1);
  });

  it("a registration the server forgot (or that can't be read) is replaced on the next sign-in, and no grant is dropped", async () => {
    env = await makeEnv();
    const old = await signedIn(env);
    const key = clientKeyOf(env.mock.issuer, `${BASE}/api/connector/callback`);
    env.now.t += 3_600_000;
    env.mock.rejectClient = true;
    await expect(env.connector.getAccessToken(alice, "mock")).rejects.toBeInstanceOf(AuthorizationRequiredError);
    expect(await env.store.getGrant(alice, "mock")).toBeDefined(); // not dropped
    env.mock.rejectClient = false;
    // The next sign-in registers again and replaces the dead record; finishing it replaces her old grant.
    const fresh = await signedIn(env);
    expect(env.mock.counts.register).toBe(2);
    expect(env.mock.accepts(old.token)).toBe(false);
    expect(env.mock.accepts(fresh.token)).toBe(true);
    // Same when the record can't be opened at all.
    const rec = (await env.store.getClient(key))!;
    await env.store.updateClientSealed(key, rec.sealed, "garbage");
    await signedIn(env, bob);
    expect(env.mock.counts.register).toBe(3);
    expect((await env.store.getClient(key))!.sealed).not.toBe("garbage");
  });
});

describe("the same flow on PostgresStore (PGlite)", () => {
  it("signs in, refreshes once under concurrency, and survives a racing delete", async () => {
    const pg = await makePglite();
    try {
      env = await makeEnv({ store: pg.store });
      const r = await browserSignIn(env, alice);
      await env.connector.completeSignIn({ principal: alice, appId: "mock", pendingId: r.params!.connector! });
      env.now.t += 3_600_000;
      env.mock.tokenDelayMs = 150;
      await Promise.all(Array.from({ length: 5 }, () => env.connector.getAccessToken(alice, "mock")));
      expect(env.mock.counts.refresh).toBe(1);
      env.now.t += 3_600_000;
      env.mock.tokenDelayMs = 250;
      const refresh = env.connector.getAccessToken(alice, "mock").catch(() => undefined);
      await new Promise((res) => setTimeout(res, 80));
      await env.connector.disconnect(alice, "mock");
      await refresh;
      expect(await pg.store.getGrant(alice, "mock")).toBeUndefined();
      const stored = JSON.stringify(await pg.sql`select sealed from connector_grants union all select sealed from connector_pending`);
      // Sealed text is random base64url, so look for a whole mock token (at_ + 24 hex), not the bare prefix.
      expect(stored).not.toMatch(/at_[0-9a-f]{24}/);
    } finally {
      await env?.close();
      await pg.close();
    }
  });
});
