import { isConnectionAuthorizationFailedError, isConnectionAuthorizationRequiredError } from "eve/connections";
import { afterEach, describe, expect, it } from "vitest";
import { approvalFor, authorizationFor } from "../src/eve/index.js";
import { alice, BASE, bob, EVE_CALLBACK, makeEnv, type Env } from "./helpers/env.js";

let env: Env;
afterEach(async () => env?.close());

const eveUser = (p: { issuer: string; id: string }) => ({ type: "user" as const, ...p });
const connection = { url: "x" };

describe("eve adapter", () => {
  it("drives sign-in through eve's three methods, with the connector's own start page as the challenge", async () => {
    env = await makeEnv();
    const app = env.connector.mcpApp("mock");
    const auth = authorizationFor(env.connector, app);
    const who = eveUser(alice);

    const missing = await auth.getToken({ principal: who, connection }).catch((e) => e);
    expect(isConnectionAuthorizationRequiredError(missing)).toBe(true);

    const started = await auth.startAuthorization({ principal: who, connection, callbackUrl: EVE_CALLBACK });
    expect(started.challenge.url!.startsWith(`${BASE}/api/connector/start?p=`)).toBe(true);
    expect(started.challenge.displayName).toBe("Mock App");

    // The browser round trip, reusing the pending sign-in eve's step created.
    const start = await env.handlers.start(new Request(started.challenge.url!, { headers: { "x-user": JSON.stringify(alice) } }));
    const back = (await fetch(start.headers.get("location")!, { redirect: "manual" })).headers.get("location")!;
    const cb = await env.handlers.callback(new Request(back, { headers: { "x-user": JSON.stringify(alice), cookie: start.headers.get("set-cookie")!.split(";")[0]! } }));
    const params = Object.fromEntries(new URL(cb.headers.get("location")!).searchParams);

    // Forged parameters don't help: the hint must be the pending id eve journaled.
    const forged = await auth.completeAuthorization({ principal: who, connection, callbackUrl: EVE_CALLBACK, resume: started.resume, callback: { params: { connector: "other", code: "x" }, method: "GET" } }).catch((e) => e);
    expect(isConnectionAuthorizationFailedError(forged)).toBe(true);
    // Another person can't use it either.
    const stolen = await auth.completeAuthorization({ principal: eveUser(bob), connection, callbackUrl: EVE_CALLBACK, resume: started.resume, callback: { params, method: "GET" } }).catch((e) => e);
    expect(isConnectionAuthorizationFailedError(stolen)).toBe(true);

    const done = await auth.completeAuthorization({ principal: who, connection, callbackUrl: EVE_CALLBACK, resume: started.resume, callback: { params, method: "GET" } });
    expect(env.mock.accepts(done.token)).toBe(true);
    expect((await auth.getToken({ principal: who, connection })).token).toBe(done.token);

    // eve's evict hook: the next getToken refreshes.
    await auth.evict!({ principal: who, connection });
    expect((await auth.getToken({ principal: who, connection })).token).not.toBe(done.token);
  });

  it("rejects an app principal and a callback on a foreign origin", async () => {
    env = await makeEnv();
    const auth = authorizationFor(env.connector, env.connector.mcpApp("mock"));
    const noUser = await auth.getToken({ principal: { type: "app" } as never, connection }).catch((e) => e);
    expect(isConnectionAuthorizationFailedError(noUser)).toBe(true);
    const foreign = await auth.startAuthorization({ principal: eveUser(alice), connection, callbackUrl: "https://evil.example/eve/v1/connections/mock/callback/a/b" }).catch((e) => e);
    expect(isConnectionAuthorizationFailedError(foreign)).toBe(true);
  });
});

describe("eve approval policy", () => {
  const ctx = (toolName: string, extra: object = {}) =>
    ({ toolName, toolInput: {}, approvedTools: new Set<string>(), callId: "c", abortSignal: new AbortController().signal, session: { auth: { current: { principalType: "user", principalId: "alice", issuer: "test", authenticator: "x" } } }, ...extra }) as never;

  it("maps allow, ask and deny to eve's return values, as a function", async () => {
    env = await makeEnv({ app: { risk: "money", tools: { lookup: "read" } } });
    const policy = approvalFor(env.connector, env.connector.mcpApp("mock"));
    expect(typeof policy).toBe("function");
    expect(await policy(ctx("mock__lookup"))).toBe("not-applicable");
    expect(await policy(ctx("mock__order"))).toBe("user-approval");
    const anon = await policy(ctx("mock__order", { session: { auth: { current: null } } }));
    expect(anon).toMatchObject({ type: "denied" });
  });

  it("a host hook that denies, or lies about allowing money, can't loosen it", async () => {
    env = await makeEnv({ app: { risk: "money" }, config: { hooks: { decide: () => "allow" } } });
    expect(await approvalFor(env.connector, env.connector.mcpApp("mock"))(ctx("mock__order"))).toBe("user-approval");
    const denying = await makeEnv({ app: { risk: "money" }, config: { hooks: { decide: () => "deny" } } });
    expect(await approvalFor(denying.connector, denying.connector.app("mock"))(ctx("mock__order"))).toMatchObject({ type: "denied" });
    await denying.close();
  });

  it("'once' for act tools never applies to money", async () => {
    env = await makeEnv({ app: { risk: "act" } });
    const once = approvalFor(env.connector, env.connector.mcpApp("mock"), { actApproval: "once" });
    expect(await once(ctx("mock__write"))).toBe("user-approval");
    expect(await once(ctx("mock__write", { approvedTools: new Set(["mock__write"]) }))).toBe("not-applicable");
    const money = await makeEnv({ app: { risk: "money" } });
    const m = approvalFor(money.connector, money.connector.app("mock"), { actApproval: "once" });
    expect(await m(ctx("mock__pay", { approvedTools: new Set(["mock__pay"]) }))).toBe("user-approval");
    await money.close();
  });

  it("every decision is audited without arguments", async () => {
    env = await makeEnv();
    await approvalFor(env.connector, env.connector.mcpApp("mock"))(ctx("mock__write", { toolInput: { secret: "do-not-log" } }));
    const rows = await env.store.listAudit(alice, 10);
    expect(rows.at(-1)).toMatchObject({ type: "tool_decision", tool: "write", decision: "ask" });
    expect(JSON.stringify(rows)).not.toContain("do-not-log");
  });
});
