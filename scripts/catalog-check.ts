/**
 * Probes every catalog server and writes catalog-report.json. Exits 1 when an MCP app no longer
 * matches its pins (resource, issuer, endpoint origins), loses PKCE S256, stops offering
 * self-registration, or can't be reached after three tries.
 *
 * API apps need an OAuth client to sign in, so nothing is sent to their providers. They are checked
 * statically: pinned https origins, scopes present, tool schemas compile to JSON schema, tool names
 * and risks consistent, and the hosts they name resolve to public addresses.
 *
 *   npm run catalog:check
 */
import { writeFile } from "node:fs/promises";
import { connect } from "node:tls";
import { inputJsonSchema } from "../src/catalog/api-validate.js";
import { builtinCatalog } from "../src/catalog/index.js";
import type { McpApp } from "../src/catalog/schema.js";
import type { ApiApp } from "../src/catalog/api.js";
import { ConnectorError } from "../src/types.js";
import { checkUrl, createSafeFetch, HYBRID_GROUP, postQuantumTlsSupported } from "../src/net/safe-fetch.js";

const behindProxy = Boolean(process.env.HTTPS_PROXY || process.env.https_proxy);
import { discoverServer } from "../src/oauth/discovery.js";

interface Row {
  id: string;
  kind?: "mcp" | "api";
  url: string;
  issuer: string;
  ok: boolean;
  /** Set when a check failed: a stable code, never server text. */
  failure?: string;
  details?: {
    resourceMetadata: "ok";
    authorizationServerMetadata: "ok";
    issuerPinned: "ok";
    endpointsHttpsOnPinnedOrigins: "ok";
    pkceS256: "ok";
    selfRegistration: "registration_endpoint" | "client_id_metadata_document" | "both";
    issParameter: boolean;
    revocationEndpoint: boolean;
    authorizationEndpoint: string;
    tokenEndpoint: string;
    registrationEndpoint?: string;
  };
  /**
   * true when both the MCP host and the token-endpoint host completed a TLS handshake offering only
   * X25519MLKEM768; false when either did not (including when the server was unreachable). Set only when discovery succeeded.
   */
  postQuantumTls?: boolean;
  postQuantumTlsHosts?: { mcp: boolean; tokenEndpoint: boolean };
}

/** Offers only the hybrid group. A completed handshake means the server supports it; any failure is recorded as false, not as an error. */
async function supportsHybrid(rawUrl: string): Promise<boolean> {
  try {
    const { url, addresses } = await checkUrl(rawUrl);
    return await new Promise<boolean>((resolve) => {
      const socket = connect({ host: addresses[0]!, port: Number(url.port || 443), servername: url.hostname, ecdhCurve: HYBRID_GROUP, minVersion: "TLSv1.3", timeout: 8_000 });
      const end = (v: boolean) => {
        socket.destroy();
        resolve(v);
      };
      socket.once("secureConnect", () => end(true));
      socket.once("error", () => end(false));
      socket.once("timeout", () => end(false));
    });
  } catch {
    return false;
  }
}

const fetchFn = createSafeFetch({ followRedirects: true, timeoutMs: 15_000 });

interface ApiRow {
  id: string;
  kind: "api";
  ok: boolean;
  failure?: string;
  baseUrl: string;
  auth: "oauth2" | "apiKey";
  provider?: string;
  scopes: number;
  tools: number;
  risks: Record<string, number>;
  hostsResolve: boolean;
}

/** No request reaches the provider: only the entry's own consistency and whether its hosts resolve to public addresses. */
async function checkApi(app: ApiApp): Promise<ApiRow> {
  const risks: Record<string, number> = {};
  let failure: string | undefined;
  for (const t of app.tools) {
    risks[t.risk] = (risks[t.risk] ?? 0) + 1;
    try {
      const json = inputJsonSchema(t);
      if (json.type !== "object") failure = `schema_not_object:${t.name}`;
    } catch {
      failure = `schema_does_not_compile:${t.name}`;
    }
  }
  const hosts = [app.baseUrl, ...app.extraOrigins, ...(app.auth.type === "oauth2" ? [app.auth.authorizationEndpoint, app.auth.tokenEndpoint, ...(app.auth.revocationEndpoint ? [app.auth.revocationEndpoint] : [])] : [])];
  if (app.auth.type === "oauth2" && app.auth.scopes.length === 0) failure ??= "no_scopes";
  if (!hosts.every((h) => h.startsWith("https://"))) failure ??= "not_https";
  let hostsResolve = true;
  for (const h of hosts) {
    try {
      await checkUrl(h);
    } catch {
      hostsResolve = false;
      failure ??= "host_does_not_resolve";
    }
  }
  return { id: app.id, kind: "api", ok: failure === undefined, ...(failure ? { failure } : {}), baseUrl: app.baseUrl, auth: app.auth.type, ...(app.auth.type === "oauth2" ? { provider: app.auth.provider } : {}), scopes: app.auth.type === "oauth2" ? app.auth.scopes.length : 0, tools: app.tools.length, risks, hostsResolve };
}

async function probe(app: McpApp): Promise<Row> {
  const row: Row = { id: app.id, kind: "mcp", url: app.url, issuer: app.issuer, ok: false };
  let last = "unknown";
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const s = await discoverServer(app, { fetch: fetchFn, allowInsecureLocalhost: false });
      const reg = s.registrationEndpoint ? (s.cimdSupported ? "both" : "registration_endpoint") : s.cimdSupported ? "client_id_metadata_document" : undefined;
      if (!reg) {
        row.failure = "no_self_registration";
        return row;
      }
      row.ok = true;
      row.details = {
        resourceMetadata: "ok",
        authorizationServerMetadata: "ok",
        issuerPinned: "ok",
        endpointsHttpsOnPinnedOrigins: "ok",
        pkceS256: "ok",
        selfRegistration: reg,
        issParameter: s.issRequired,
        revocationEndpoint: Boolean(s.revocationEndpoint),
        authorizationEndpoint: s.authorizationEndpoint,
        tokenEndpoint: s.tokenEndpoint,
        ...(s.registrationEndpoint ? { registrationEndpoint: s.registrationEndpoint } : {}),
      };
      // Behind a proxy the handshake would be with the proxy, so nothing is recorded rather than a wrong answer.
      if (!behindProxy) {
        const [mcp, tokenEndpoint] = await Promise.all([supportsHybrid(app.url), supportsHybrid(s.tokenEndpoint)]);
        row.postQuantumTlsHosts = { mcp, tokenEndpoint };
        row.postQuantumTls = mcp && tokenEndpoint;
      }
      return row;
    } catch (e) {
      last = e instanceof ConnectorError ? e.code : "error";
      // Only an unreachable server is worth retrying; a mismatch won't fix itself.
      if (last !== "discovery_unreachable") break;
      await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)));
    }
  }
  row.failure = last;
  return row;
}

if (!postQuantumTlsSupported()) console.log("note: this runtime cannot offer X25519MLKEM768, so every postQuantumTls value below is false.");
if (behindProxy) console.log("note: HTTPS_PROXY is set, so postQuantumTls is not measured (the handshake would be with the proxy, not the server). Run it from a network without one.");
const rows: (Row | ApiRow)[] = [];
for (const app of builtinCatalog) rows.push(app.kind === "api" ? await checkApi(app) : await probe(app));
const failed = rows.filter((r) => !r.ok);
const report = { checkedAt: new Date().toISOString(), summary: { apps: rows.length, ok: rows.length - failed.length, failed: failed.length }, apps: rows };
await writeFile("catalog-report.json", `${JSON.stringify(report, null, 2)}\n`);

for (const r of rows) {
  if (r.kind === "api") {
    const a = r as ApiRow;
    console.log(`${a.ok ? "ok  " : "FAIL"} ${a.id.padEnd(9)} api ${a.ok ? `tools=${a.tools} risks=${JSON.stringify(a.risks)} scopes=${a.scopes}` : `failure=${a.failure}`} (static, no provider called)`);
    continue;
  }
  const d = (r as Row).details;
  console.log(`${r.ok ? "ok  " : "FAIL"} ${r.id.padEnd(9)} ${r.ok ? `registration=${d!.selfRegistration} iss=${d!.issParameter} revoke=${d!.revocationEndpoint} postQuantumTls=${r.postQuantumTls ?? "unmeasured"}` : `failure=${r.failure}`}`);
}
console.log(`${report.summary.ok}/${report.summary.apps} apps ok`);
process.exit(failed.length > 0 ? 1 : 0);
