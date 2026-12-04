import { createConnector, type Connector, type ConnectorConfig } from "../../src/connector.js";
import { createHandlers, type Handlers } from "../../src/http/index.js";
import { MemoryStore } from "../../src/store/memory.js";
import type { Store } from "../../src/store/types.js";
import type { CatalogAppInput } from "../../src/catalog/schema.js";
import type { Principal } from "../../src/types.js";
import { MockServer } from "./mock-server.js";

export const BASE = "http://127.0.0.1:3999";
export const KEY_A = Buffer.alloc(32, 1).toString("base64");
export const KEY_B = Buffer.alloc(32, 2).toString("base64");
export const alice: Principal = { issuer: "test", id: "alice" };
export const bob: Principal = { issuer: "test", id: "bob" };

export const header = (p: Principal) => JSON.stringify(p);

export interface Env {
  mock: MockServer;
  connector: Connector;
  handlers: Handlers;
  store: Store;
  app: string;
  now: { t: number };
  connected: string[];
  close(): Promise<void>;
}

export async function makeEnv(opts: { store?: Store; mock?: MockServer; app?: Partial<CatalogAppInput>; config?: Partial<ConnectorConfig> } = {}): Promise<Env> {
  const mock = opts.mock ?? (await new MockServer().start());
  const store = opts.store ?? new MemoryStore();
  const now = { t: 1_700_000_000_000 };
  const connected: string[] = [];
  const entry: CatalogAppInput = {
    id: "mock",
    name: "Mock App",
    url: mock.mcpUrl,
    issuer: mock.issuer,
    description: "A mock app.",
    risk: "act",
    scopes: ["data:read_write"],
    homepage: "https://example.com",
    ...opts.app,
  };
  const connector = createConnector({
    baseUrl: BASE,
    keys: { current: "k1", keys: { k1: KEY_A } },
    store,
    catalog: [entry],
    allowInsecureLocalhost: true,
    now: () => now.t,
    hooks: { onConnected: (p) => void connected.push(p.id) },
    ...opts.config,
  });
  const handlers = createHandlers(connector, {
    // The host's own session: tests put it in a header.
    resolvePrincipal: (req) => {
      const h = req.headers.get("x-user");
      return h ? (JSON.parse(h) as Principal) : null;
    },
    describePrincipal: (p) => `${p.id}@${p.issuer}`,
  });
  return { mock, connector, handlers, store, app: "mock", now, connected, close: () => mock.stop() };
}

export const EVE_CALLBACK = `${BASE}/eve/v1/connections/mock/callback/attempt1/token1`;

/** Plays the browser: start page, authorization server, callback. Returns what eve's hook would be handed. */
export async function browserSignIn(env: Env, principal: Principal, opts: { as?: Principal | null; cookie?: string | null; appId?: string } = {}) {
  const appId = opts.appId ?? env.app;
  const begun = await env.connector.beginSignIn({ principal, appId, callbackUrl: EVE_CALLBACK, callbackPathPrefix: "/eve/v1/connections/" });
  const who = opts.as === undefined ? principal : opts.as;
  const userHeader: Record<string, string> = who ? { "x-user": header(who) } : {};
  const start = await env.handlers.start(new Request(begun.startUrl, { headers: userHeader }));
  const cookie = opts.cookie === undefined ? (start.headers.get("set-cookie") ?? "").split(";")[0]! : (opts.cookie ?? "");
  if (start.status !== 303) return { begun, start, callback: undefined as Response | undefined, params: undefined };
  const authorize = await fetch(start.headers.get("location")!, { redirect: "manual" });
  const back = authorize.headers.get("location")!;
  const callback = await env.handlers.callback(new Request(back, { headers: { ...userHeader, ...(cookie ? { cookie } : {}) } }));
  const loc = callback.headers.get("location");
  const params = loc ? Object.fromEntries(new URL(loc).searchParams) : undefined;
  return { begun, start, callback, params, back };
}
