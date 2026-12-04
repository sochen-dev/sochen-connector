import { discoverAuthorizationServerMetadata, discoverOAuthProtectedResourceMetadata } from "@modelcontextprotocol/sdk/client/auth.js";
import type { AuthorizationServerMetadata } from "@modelcontextprotocol/sdk/shared/auth.js";
import type { CatalogApp } from "../catalog/schema.js";
import { ConnectorError } from "../types.js";
import type { ValidatedServer } from "./types.js";

export interface DiscoveryOptions {
  readonly fetch: typeof fetch;
  readonly allowInsecureLocalhost: boolean;
}

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);
const unreachable = (): never => {
  throw new ConnectorError("discovery_unreachable", "Could not reach the app's sign-in server.", true);
};
const bad = (code: string): never => {
  throw new ConnectorError(code, "The app's sign-in server did not match what this app expects.");
};

/** Lower-cases the origin and drops one trailing slash, so "https://x.example" and "https://x.example/" compare equal. */
export function canonicalUrl(raw: string): string {
  const u = new URL(raw);
  return `${u.origin}${u.pathname.replace(/\/$/, "")}${u.search}`;
}

/** The URL the grant is for: what the catalog says the resource is, as a URL object for the SDK. */
export function resourceOf(app: CatalogApp): string {
  return app.resource ?? app.url;
}

function acceptable(raw: string, opts: DiscoveryOptions): URL {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return bad("metadata_invalid");
  }
  const local = opts.allowInsecureLocalhost && u.protocol === "http:" && LOOPBACK.has(u.hostname);
  if ((u.protocol !== "https:" && !local) || u.username || u.password) return bad("endpoint_not_https");
  return u;
}

/**
 * Looks the app's servers up and holds them to the catalog's pins:
 * - the protected resource states the catalog's resource, and names the pinned issuer;
 * - the authorization server's own `issuer` equals the pinned issuer exactly;
 * - every endpoint is https and on the issuer's origin (or an origin the catalog lists);
 * - PKCE S256 is advertised.
 */
export async function discoverServer(app: CatalogApp, opts: DiscoveryOptions): Promise<ValidatedServer> {
  let resource;
  try {
    resource = await discoverOAuthProtectedResourceMetadata(app.url, undefined, opts.fetch);
  } catch {
    return unreachable();
  }
  if (canonicalUrl(String(resource.resource)) !== canonicalUrl(resourceOf(app))) bad("resource_mismatch");
  const servers = (resource.authorization_servers ?? []).map((s) => {
    try {
      return canonicalUrl(s);
    } catch {
      return "";
    }
  });
  if (!servers.includes(canonicalUrl(app.issuer))) bad("issuer_not_advertised");

  let meta: AuthorizationServerMetadata | undefined;
  try {
    meta = await discoverAuthorizationServerMetadata(app.issuer, { fetchFn: opts.fetch });
  } catch {
    return unreachable();
  }
  if (!meta) return unreachable();
  if (meta.issuer !== app.issuer) bad("issuer_mismatch");

  const allowed = new Set([new URL(app.issuer).origin, ...(app.endpointOrigins ?? []).map((o) => new URL(o).origin)]);
  const endpoint = (raw: string | undefined, required: boolean): string | undefined => {
    if (raw === undefined) return required ? bad("endpoint_missing") : undefined;
    const u = acceptable(raw, opts);
    if (!allowed.has(u.origin)) bad("endpoint_origin");
    return u.toString();
  };
  const authorizationEndpoint = endpoint(meta.authorization_endpoint, true)!;
  const tokenEndpoint = endpoint(meta.token_endpoint, true)!;
  const registrationEndpoint = endpoint(meta.registration_endpoint, false);
  const revocationEndpoint = endpoint((meta as { revocation_endpoint?: string }).revocation_endpoint, false);

  const methods = meta.code_challenge_methods_supported;
  if (!Array.isArray(methods) || !methods.includes("S256")) bad("pkce_unsupported");
  if (meta.response_types_supported && !meta.response_types_supported.includes("code")) bad("code_flow_unsupported");

  const m = meta as Record<string, unknown>;
  const metadata = {
    issuer: meta.issuer,
    authorization_endpoint: authorizationEndpoint,
    token_endpoint: tokenEndpoint,
    ...(registrationEndpoint ? { registration_endpoint: registrationEndpoint } : {}),
    ...(revocationEndpoint ? { revocation_endpoint: revocationEndpoint } : {}),
    response_types_supported: ["code"],
    code_challenge_methods_supported: ["S256"],
    ...(meta.grant_types_supported ? { grant_types_supported: meta.grant_types_supported } : {}),
    ...(meta.token_endpoint_auth_methods_supported ? { token_endpoint_auth_methods_supported: meta.token_endpoint_auth_methods_supported } : {}),
  } as AuthorizationServerMetadata;

  return {
    issuer: meta.issuer,
    authorizationEndpoint,
    tokenEndpoint,
    ...(registrationEndpoint ? { registrationEndpoint } : {}),
    ...(revocationEndpoint ? { revocationEndpoint } : {}),
    issRequired: m.authorization_response_iss_parameter_supported === true,
    cimdSupported: m.client_id_metadata_document_supported === true,
    metadata,
  };
}

/** True when a re-discovered server differs from the one a grant was made with. */
export function drifted(stored: ValidatedServer, now: ValidatedServer): boolean {
  return (
    stored.issuer !== now.issuer ||
    stored.tokenEndpoint !== now.tokenEndpoint ||
    stored.authorizationEndpoint !== now.authorizationEndpoint ||
    stored.revocationEndpoint !== now.revocationEndpoint
  );
}
