import { z } from "zod";
import { ConnectorError, RISKS, type Risk } from "../types.js";
import type { ApiApp, ApiAppInput, ApiTool } from "./api.js";
import { createCatalogSchema, noControl } from "./schema.js";


const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);
/** What an authorization request always carries: a catalog entry cannot replace these. */
const RESERVED_AUTH_PARAMS = new Set(["response_type", "client_id", "redirect_uri", "state", "scope", "user_scope", "code_challenge", "code_challenge_method", "code_verifier", "client_secret", "resource"]);
const rank = (r: Risk) => RISKS.indexOf(r);

const bad = (id: string, why: string): never => {
  throw new ConnectorError("catalog_invalid", `API app "${id}" is invalid: ${why}`);
};

function origin(raw: string, allowLocal: boolean, what: string, id: string, originOnly: boolean): string {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return bad(id, `${what} is not a URL`);
  }
  const ok = u.protocol === "https:" || (allowLocal && u.protocol === "http:" && LOOPBACK.has(u.hostname));
  if (!ok || u.username || u.password || u.hash) bad(id, `${what} must be an https URL without credentials or fragment`);
  if (originOnly && (u.pathname !== "/" || u.search)) bad(id, `${what} must be an origin only`);
  return u.origin;
}

/** The input schema must be an object that turns into plain JSON schema (it is what the agent sees). */
export function inputJsonSchema(tool: ApiTool): Record<string, unknown> {
  const json = z.toJSONSchema(tool.input as z.ZodType, { target: "draft-7", io: "input" }) as Record<string, unknown>;
  delete json.$schema;
  return json;
}

/** Checks one API app: pinned https origins, scopes present, tools well formed, schemas compile, risk matches the worst tool. Returns it frozen (shallowly: tools hold zod schemas). */
export function validateApiApp(input: ApiAppInput, allowLocal: boolean): ApiApp {
  const id = typeof input.id === "string" ? input.id : "?";
  // The serializable top-level fields go through the same rules as MCP entries.
  const base = createCatalogSchema(allowLocal).safeParse({ id, name: input.name, url: input.baseUrl, issuer: input.baseUrl, description: input.description, risk: input.risk, category: input.category, icon: input.icon, homepage: input.homepage });
  if (!base.success) bad(id, base.error.issues.map((i) => `${i.path.join(".")} ${i.message}`).join("; "));
  const baseOrigin = origin(input.baseUrl, allowLocal, "baseUrl", id, true);
  const extraOrigins = (input.extraOrigins ?? []).map((o) => origin(o, allowLocal, "extraOrigins entry", id, true));
  if (extraOrigins.length > 4) bad(id, "at most 4 extraOrigins");
  if (typeof input.docs !== "string" || !input.docs.startsWith("https://")) bad(id, "docs must be the https URL of the provider's API documentation");

  const auth = input.auth;
  if (auth.type === "oauth2") {
    origin(auth.authorizationEndpoint, allowLocal, "authorizationEndpoint", id, false);
    origin(auth.tokenEndpoint, allowLocal, "tokenEndpoint", id, false);
    if (auth.revocationEndpoint) origin(auth.revocationEndpoint, allowLocal, "revocationEndpoint", id, false);
    if (!/^[a-z][a-z0-9-]{0,23}$/.test(auth.provider)) bad(id, "auth.provider is a short lowercase name");
    if (!Array.isArray(auth.scopes) || auth.scopes.length === 0 || auth.scopes.length > 30 || auth.scopes.some((s) => typeof s !== "string" || !/^[^\s,]{1,200}$/.test(s))) bad(id, "auth.scopes must list the scopes (1 to 30, no spaces or commas)");
    if (typeof auth.pkce !== "boolean") bad(id, "auth.pkce must be true or false");
    if (auth.clientFrom !== "host") bad(id, 'auth.clientFrom must be "host"');
    for (const [k, v] of Object.entries(auth.extraAuthParams ?? {})) {
      if (RESERVED_AUTH_PARAMS.has(k.toLowerCase()) || !/^[a-z_]{1,32}$/.test(k) || typeof v !== "string" || v.length > 100 || !noControl(v)) bad(id, `auth.extraAuthParams.${k} is not allowed`);
    }
  } else if (auth.type === "apiKey") {
    if (Number(Boolean(auth.header)) + Number(Boolean(auth.query)) !== 1) bad(id, "apiKey auth names exactly one of header or query");
    if (auth.header && !/^[A-Za-z0-9-]{1,64}$/.test(auth.header)) bad(id, "apiKey header name is invalid");
    if (auth.query && !/^[A-Za-z0-9_.-]{1,64}$/.test(auth.query)) bad(id, "apiKey query name is invalid");
    if (typeof auth.help !== "string" || auth.help.length < 1 || auth.help.length > 500 || !noControl(auth.help)) bad(id, "apiKey auth needs help text");
  } else bad(id, "auth.type must be oauth2 or apiKey");

  if (!Array.isArray(input.tools) || input.tools.length === 0 || input.tools.length > 40) bad(id, "needs 1 to 40 tools");
  const names = new Set<string>();
  let worst: Risk = "read";
  for (const t of input.tools) {
    const where = `tool "${t?.name}"`;
    if (typeof t?.name !== "string" || !/^[a-z][a-z0-9_]{0,40}$/.test(t.name)) bad(id, `${where}: name is snake_case, at most 41 characters`);
    if (`${id}__${t.name}`.length > 64) bad(id, `${where}: <app>__<tool> is longer than 64 characters`);
    if (names.has(t.name)) bad(id, `${where}: duplicate name`);
    names.add(t.name);
    if (typeof t.description !== "string" || t.description.length < 10 || t.description.length > 600 || !noControl(t.description)) bad(id, `${where}: description is 10 to 600 characters`);
    if (!RISKS.includes(t.risk)) bad(id, `${where}: risk is read, act, money or message`);
    if (typeof t.request !== "function") bad(id, `${where}: request must be a function`);
    if (t.next !== undefined && typeof t.next !== "function") bad(id, `${where}: next must be a function`);
    if (t.shape !== undefined && typeof t.shape !== "function") bad(id, `${where}: shape must be a function`);
    if (t.scopes !== undefined && (!Array.isArray(t.scopes) || t.scopes.length === 0 || (auth.type === "oauth2" && !t.scopes.every((s) => auth.scopes.includes(s))))) bad(id, `${where}: scopes must be a non-empty subset of the app's scopes`);
    try {
      const json = inputJsonSchema(t);
      if (json.type !== "object") bad(id, `${where}: input must be an object schema`);
    } catch (e) {
      if (e instanceof ConnectorError) throw e;
      bad(id, `${where}: input schema does not compile to JSON schema`);
    }
    if (rank(t.risk) > rank(worst)) worst = t.risk;
  }
  if (input.risk !== worst) bad(id, `risk must be the worst tool's risk (${worst})`);

  const app: ApiApp = { ...input, extraOrigins, tools: Object.freeze([...input.tools]), auth: Object.freeze({ ...auth }) as ApiApp["auth"] };
  void baseOrigin;
  return Object.freeze(app);
}
