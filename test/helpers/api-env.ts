import { z } from "zod";
import { createConnector, type Connector, type ConnectorConfig } from "../../src/connector.js";
import { createHandlers, type Handlers } from "../../src/http/index.js";
import { MemoryStore } from "../../src/store/memory.js";
import type { Store } from "../../src/store/types.js";
import { defineApiTool, type ApiAppInput } from "../../src/catalog/api.js";
import type { Principal } from "../../src/types.js";
import { ApiMock } from "./api-mock.js";
import { BASE, header, KEY_A } from "./env.js";

export { alice, bob, BASE, header } from "./env.js";

export const HOST_CLIENT = { id: "host-client-id-1", secret: "host-secret-1" };
export const OWN_CLIENT = { id: "my-own-client-id.apps", secret: "my-own-secret-value" };

/** An API app and an API-key app that talk to the mock. Wording is the test's own. */
export function testApps(origin: string): ApiAppInput[] {
  const tools = [
    defineApiTool({ name: "ping", description: "Echo a value.", risk: "read", input: z.object({ q: z.string().max(50).default("hi") }), request: (i) => ({ method: "GET", path: "/api/echo", query: { q: i.q } }) }),
    defineApiTool({ name: "big", description: "Return a huge body.", risk: "read", input: z.object({}), request: () => ({ method: "GET", path: "/api/big" }) }),
    defineApiTool({ name: "long", description: "Return a long text.", risk: "read", input: z.object({}), request: () => ({ method: "GET", path: "/api/long" }) }),
    defineApiTool({ name: "limited", description: "Always rate limited.", risk: "read", input: z.object({}), request: () => ({ method: "GET", path: "/api/limited" }) }),
    defineApiTool({ name: "wander", description: "Tries to leave the pinned origin.", risk: "read", input: z.object({ how: z.enum(["origin", "double_slash", "absolute"]) }), request: (i) => (i.how === "origin" ? { method: "GET", path: "/api/echo", origin: "http://evil.example" } : { method: "GET", path: i.how === "double_slash" ? "//evil.example/x" : "http://evil.example/x" }) }),
    defineApiTool({ name: "save_note", description: "Save a note.", risk: "act", input: z.object({ text: z.string().max(100) }), request: (i) => ({ method: "POST", path: "/api/note", body: { text: i.text } }), summarize: (i) => `Save the note "${i.text}"` }),
    defineApiTool({ name: "send_note", description: "Send a note to someone.", risk: "message", input: z.object({ to: z.string().max(60), text: z.string().max(100) }), request: (i) => ({ method: "POST", path: "/api/note", body: i }), summarize: (i) => `Send a note to ${i.to}` }),
  ];
  return [
    {
      kind: "api",
      id: "testapi",
      name: "Test API",
      description: "A test API app.",
      risk: "message",
      homepage: "https://example.com",
      baseUrl: origin,
      auth: { type: "oauth2", provider: "testprov", authorizationEndpoint: `${origin}/authorize`, tokenEndpoint: `${origin}/token`, revocationEndpoint: `${origin}/revoke`, scopes: ["testprov.read", "testprov.write"], pkce: true, clientFrom: "host" },
      tools,
      docs: "https://example.com/docs",
    },
    {
      kind: "api",
      id: "keyapi",
      name: "Key API",
      description: "A test API-key app.",
      risk: "read",
      homepage: "https://example.com",
      baseUrl: origin,
      auth: { type: "apiKey", header: "x-api-key", help: "Find your key in the test console." },
      tools: [defineApiTool({ name: "ping", description: "Echo a value back.", risk: "read", input: z.object({}), request: () => ({ method: "GET", path: "/api/echo" }) })],
      docs: "https://example.com/docs",
    },
  ];
}

export interface ApiEnv {
  mock: ApiMock;
  connector: Connector;
  handlers: Handlers;
  store: Store;
  now: { t: number };
  close(): Promise<void>;
}

export async function makeApiEnv(opts: { store?: Store; config?: Partial<ConnectorConfig>; hostClient?: boolean } = {}): Promise<ApiEnv> {
  const mock = await new ApiMock().start();
  mock.clients.set(HOST_CLIENT.id, HOST_CLIENT.secret);
  mock.clients.set(OWN_CLIENT.id, OWN_CLIENT.secret);
  const store = opts.store ?? new MemoryStore();
  const now = { t: 1_700_000_000_000 };
  const connector = createConnector({
    baseUrl: BASE,
    keys: { current: "k1", keys: { k1: KEY_A } },
    store,
    catalog: testApps(mock.origin),
    allowInsecureLocalhost: true,
    now: () => now.t,
    ...(opts.hostClient === false ? {} : { clients: { testprov: HOST_CLIENT } }),
    ...opts.config,
  });
  const handlers = createHandlers(connector, {
    resolvePrincipal: (req) => {
      const h = req.headers.get("x-user");
      return h ? (JSON.parse(h) as Principal) : null;
    },
    describePrincipal: (p) => `${p.id}@${p.issuer}`,
  });
  return { mock, connector, handlers, store, now, close: () => mock.stop() };
}

/** Plays the browser through an OAuth API app's sign-in. */
export async function apiSignIn(env: ApiEnv, who: Principal, appId = "testapi") {
  const begun = await env.connector.beginSignIn({ principal: who, appId });
  const h = { "x-user": header(who) };
  const start = await env.handlers.start(new Request(begun.startUrl, { headers: h }));
  if (start.status !== 303) return { start, callback: undefined as Response | undefined };
  const cookie = (start.headers.get("set-cookie") ?? "").split(";")[0]!;
  const authorize = await fetch(start.headers.get("location")!, { redirect: "manual" });
  const back = authorize.headers.get("location")!;
  const callback = await env.handlers.callback(new Request(back, { headers: { ...h, cookie } }));
  return { start, callback, back };
}

/** GET a page that carries a form, then POST fields to it the way the browser would. */
export async function postForm(env: ApiEnv, who: Principal | null, url: string, fields: Record<string, string>, route: (r: Request) => Promise<Response>) {
  const h: Record<string, string> = who ? { "x-user": header(who) } : {};
  const page = await route(new Request(url, { headers: h }));
  const cookie = (page.headers.get("set-cookie") ?? "").split(";")[0]!;
  const nonce = cookie.split("=")[1] ?? "";
  const body = new URLSearchParams({ n: nonce, ...fields });
  return route(new Request(url, { method: "POST", headers: { ...h, cookie, origin: BASE, "content-type": "application/x-www-form-urlencoded" }, body }));
}
