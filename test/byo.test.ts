import { afterEach, describe, expect, it } from "vitest";
import { alice, apiSignIn, bob, BASE, HOST_CLIENT, makeApiEnv, OWN_CLIENT, postForm, type ApiEnv } from "./helpers/api-env.js";

let env: ApiEnv;
afterEach(async () => env?.close());

const SECOND = { id: "second-client-id-2.apps", secret: "second-secret-value" };
const clientUrl = `${BASE}/api/connector/client?provider=testprov`;
const save = (e: ApiEnv, who: typeof alice, c: { id: string; secret: string }) => postForm(e, who, clientUrl, { id: c.id, secret: c.secret }, e.handlers.client);

describe("people bringing their own client", () => {
  it("saves it on the connector's page, sealed, and never shows the secret again", async () => {
    env = await makeApiEnv({ hostClient: false });
    // The page shows the exact redirect address to register.
    const page = await env.handlers.client(new Request(clientUrl, { headers: { "x-user": JSON.stringify(alice) } }));
    expect(await page.text()).toContain(`${BASE}/api/connector/callback`);
    expect((await env.handlers.client(new Request(clientUrl))).status).toBe(401);

    expect((await save(env, alice, { id: "short", secret: "x" })).status).toBe(400);
    const done = await save(env, alice, OWN_CLIENT);
    expect(done.status).toBe(303);
    const after = await (await env.handlers.client(new Request(`${BASE}${done.headers.get("location")!}`, { headers: { "x-user": JSON.stringify(alice) } }))).text();
    expect(after).toContain(OWN_CLIENT.id);
    expect(after).not.toContain(OWN_CLIENT.secret);
    // At rest and in the audit trail the secret is nowhere.
    const rec = JSON.stringify(await env.store.getPersonalClient(alice, "testprov"));
    expect(rec).not.toContain(OWN_CLIENT.secret);
    expect(rec).not.toContain(OWN_CLIENT.id);
    const audit = JSON.stringify(await env.store.listAudit(alice, 50));
    expect(audit).toContain("client_saved");
    expect(audit).not.toContain(OWN_CLIENT.secret);
  });

  it("uses the person's client, else the host's, else lists the app as needing setup", async () => {
    env = await makeApiEnv({ hostClient: false });
    const c = env.connector;
    const row = async () => (await c.available(alice)).find((r) => r.id === "testapi")!;
    expect(await row()).toMatchObject({ status: "needs_setup", url: `${BASE}/api/connector/client?provider=testprov` });
    expect(await c.call(alice, { app: "testapi", tool: "ping" })).toMatchObject({ status: "needs_setup" });
    await c.savePersonalClient(alice, "testprov", OWN_CLIENT);
    expect(await row()).toMatchObject({ status: "available" });
    await apiSignIn(env, alice);
    expect(env.mock.authorizeQueries[0]!.get("client_id")).toBe(OWN_CLIENT.id);
    await env.close();

    // With a host client too, the person's own still wins, and others get the host's.
    env = await makeApiEnv();
    await env.connector.savePersonalClient(alice, "testprov", OWN_CLIENT);
    await apiSignIn(env, alice);
    await apiSignIn(env, bob);
    expect(env.mock.authorizeQueries.map((q) => q.get("client_id"))).toEqual([OWN_CLIENT.id, HOST_CLIENT.id]);
  });

  it("ties a grant to the client that made it, and a changed or removed client revokes it", async () => {
    env = await makeApiEnv();
    const c = env.connector;
    await c.savePersonalClient(alice, "testprov", OWN_CLIENT);
    await apiSignIn(env, alice);
    await apiSignIn(env, bob); // made with the host's client
    expect((await env.store.getGrant(alice, "testapi"))!.clientKey).toMatch(/^person:testprov:/);
    expect((await env.store.getGrant(bob, "testapi"))!.clientKey).toMatch(/^host:testprov:/);

    // Refresh goes back to the same client.
    env.now.t += 3_700_000;
    await c.getAccessToken(alice, "testapi");
    await c.getAccessToken(bob, "testapi");
    const refreshes = env.mock.tokenCalls.filter((t) => t.grant === "refresh_token");
    expect(refreshes.map((t) => [t.clientId, t.secretOk])).toEqual([[OWN_CLIENT.id, true], [HOST_CLIENT.id, true]]);

    // A different client: her grant is revoked (provider told), his is untouched.
    env.mock.clients.set(SECOND.id, SECOND.secret);
    await c.savePersonalClient(alice, "testprov", SECOND);
    expect(await c.listConnected(alice)).toEqual([]);
    await c.processRevocations();
    expect(env.mock.revoked.length).toBeGreaterThan(0);
    expect(await c.listConnected(bob)).toHaveLength(1);
    expect((await c.call(alice, { app: "testapi", tool: "ping" })).status).toBe("needs_sign_in");

    await apiSignIn(env, alice);
    expect(await c.listConnected(alice)).toHaveLength(1);
    await c.deletePersonalClient(alice, "testprov");
    expect(await c.listConnected(alice)).toEqual([]);
    expect(await c.personalClientInfo(alice, "testprov")).toBeUndefined();
  });

  it("keeps one person's client out of everyone else's reach", async () => {
    env = await makeApiEnv({ hostClient: false });
    const c = env.connector;
    await c.savePersonalClient(alice, "testprov", OWN_CLIENT);
    expect(await c.personalClientInfo(bob, "testprov")).toBeUndefined();
    expect(await c.resolveClient(bob, "testprov")).toBeUndefined();
    expect((await c.available(bob)).find((r) => r.id === "testapi")!.status).toBe("needs_setup");
    // Even her sealed record copied into his row can't be opened: it is bound to her.
    const rec = (await env.store.getPersonalClient(alice, "testprov"))!;
    await env.store.putPersonalClient({ ...rec, principal: bob });
    expect(await c.resolveClient(bob, "testprov")).toBeUndefined();
    const page = await (await env.handlers.client(new Request(clientUrl, { headers: { "x-user": JSON.stringify(bob) } }))).text();
    expect(page).not.toContain(OWN_CLIENT.id);
  });

  it("can be turned off, or limited to some providers", async () => {
    env = await makeApiEnv({ hostClient: false, config: { allowPersonalClients: false } });
    await expect(env.connector.savePersonalClient(alice, "testprov", OWN_CLIENT)).rejects.toMatchObject({ code: "personal_clients_off" });
    expect((await env.handlers.client(new Request(clientUrl, { headers: { "x-user": JSON.stringify(alice) } }))).status).toBe(404);
    // Nothing to set up and nothing configured: the app is not offered, rather than offered and broken.
    expect((await env.connector.available(alice)).map((r) => r.id)).toEqual(["keyapi"]);
    await env.close();
    env = await makeApiEnv({ hostClient: false, config: { allowPersonalClients: ["slack"] } });
    expect(env.connector.canBringOwnClient("testprov")).toBe(false);
    expect(env.connector.canBringOwnClient("slack")).toBe(true);
  });
});
