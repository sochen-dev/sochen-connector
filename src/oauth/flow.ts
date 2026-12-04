import { exchangeAuthorization, refreshAuthorization, registerClient, startAuthorization } from "@modelcontextprotocol/sdk/client/auth.js";
import { InvalidClientError, InvalidGrantError, UnauthorizedClientError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import type { OAuthClientInformationMixed, OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";
import { createHash } from "node:crypto";
import { spyFetch, Unavailable } from "../failure.js";
import { ConnectorError } from "../types.js";
import type { ValidatedServer } from "./types.js";

export const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

export interface ClientIdentity {
  readonly name: string;
  readonly uri?: string;
  readonly logoUri?: string;
  readonly policyUri?: string;
  readonly tosUri?: string;
  /** An https URL of a client ID metadata document the host serves. Used instead of registering, where the server supports it. */
  readonly metadataUrl?: string;
}

/** One client per (authorization server, redirect URI): shared by everyone using that server through this host. */
export const clientKeyOf = (issuer: string, redirectUri: string) => sha256(`${issuer}\n${redirectUri}`);

export function clientMetadata(identity: ClientIdentity, redirectUri: string, scope?: string) {
  return {
    client_name: identity.name,
    ...(identity.uri ? { client_uri: identity.uri } : {}),
    ...(identity.logoUri ? { logo_uri: identity.logoUri } : {}),
    ...(identity.policyUri ? { policy_uri: identity.policyUri } : {}),
    ...(identity.tosUri ? { tos_uri: identity.tosUri } : {}),
    redirect_uris: [redirectUri],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
    ...(scope ? { scope } : {}),
  };
}

export async function register(server: ValidatedServer, identity: ClientIdentity, redirectUri: string, scope: string | undefined, fetchFn: typeof fetch): Promise<OAuthClientInformationMixed> {
  if (!server.registrationEndpoint) throw new ConnectorError("registration_unsupported", "This app does not allow this application to sign in.");
  let info;
  try {
    info = await registerClient(server.issuer, { metadata: server.metadata, clientMetadata: clientMetadata(identity, redirectUri, scope), fetchFn });
  } catch {
    throw new ConnectorError("registration_failed", "The app refused to register this application.", true);
  }
  if (!info.client_id || (info.redirect_uris && !info.redirect_uris.includes(redirectUri))) {
    throw new ConnectorError("registration_failed", "The app refused to register this application.");
  }
  return info;
}

export async function authorizeUrl(server: ValidatedServer, client: OAuthClientInformationMixed, redirectUri: string, state: string, resource: string, scope?: string) {
  const { authorizationUrl, codeVerifier } = await startAuthorization(server.issuer, {
    metadata: server.metadata,
    clientInformation: client,
    redirectUrl: redirectUri,
    state,
    resource: new URL(resource),
    ...(scope ? { scope } : {}),
  });
  return { url: authorizationUrl.toString(), verifier: codeVerifier };
}

export interface Tokens {
  readonly accessToken: string;
  readonly refreshToken?: string;
  readonly scope?: string;
  readonly expiresAt: number | null;
}

/** Tokens the server did issue but that were refused: the caller must revoke them rather than just drop them. */
export class TokensRefused extends ConnectorError {
  constructor(code: string, readonly tokens: Tokens) {
    super(code, "The app granted more than was requested.");
    this.name = "TokensRefused";
  }
}

/** No access token is trusted for longer than ten years, whatever the server says. */
const MAX_LIFETIME_S = 315_360_000;

function toTokens(t: OAuthTokens, now: number, requested: readonly string[] | undefined, previousRefresh?: string): Tokens {
  if (!t.access_token || t.token_type?.toLowerCase() !== "bearer") throw new ConnectorError("token_invalid", "The app sent an unusable token.");
  const tokens: Tokens = {
    accessToken: t.access_token,
    ...((t.refresh_token ?? previousRefresh) ? { refreshToken: t.refresh_token ?? previousRefresh } : {}),
    ...(t.scope ? { scope: t.scope } : {}),
    // A whole number of seconds, bounded: a fractional or enormous value must never reach a bigint column.
    expiresAt: typeof t.expires_in === "number" && Number.isFinite(t.expires_in) && t.expires_in >= 1 ? now + Math.min(Math.floor(t.expires_in), MAX_LIFETIME_S) * 1000 : null,
  };
  // A grant may be narrower than what was asked, never wider.
  if (requested?.length && t.scope) {
    const asked = new Set(requested);
    if (t.scope.split(/\s+/).filter(Boolean).some((s) => !asked.has(s))) throw new TokensRefused("scope_mismatch", tokens);
  }
  return tokens;
}

export async function exchange(server: ValidatedServer, client: OAuthClientInformationMixed, code: string, verifier: string, redirectUri: string, resource: string, requested: readonly string[] | undefined, now: number, fetchFn: typeof fetch): Promise<Tokens> {
  let t: OAuthTokens;
  try {
    t = await exchangeAuthorization(server.issuer, { metadata: server.metadata, clientInformation: client, authorizationCode: code, codeVerifier: verifier, redirectUri, resource: new URL(resource), fetchFn });
  } catch (e) {
    // The server no longer knows our registration: the caller marks it dead so the next sign-in registers again.
    if (e instanceof InvalidClientError) throw new ConnectorError("invalid_client", "The app no longer recognises this application.");
    throw new ConnectorError("exchange_failed", "The app did not accept the sign-in.");
  }
  return toTokens(t, now, requested);
}

/**
 * Throws ConnectorError with code "invalid_grant" when the server says the refresh token is dead,
 * "invalid_client" when it no longer knows this application's registration, else a retryable error.
 */
export async function refresh(server: ValidatedServer, client: OAuthClientInformationMixed, refreshToken: string, resource: string, requested: readonly string[] | undefined, now: number, fetchFn: typeof fetch): Promise<Tokens> {
  let t: OAuthTokens;
  const spy = spyFetch(fetchFn, () => now);
  try {
    t = await refreshAuthorization(server.issuer, { metadata: server.metadata, clientInformation: client, refreshToken, resource: new URL(resource), fetchFn: spy.fetch });
  } catch (e) {
    if (e instanceof InvalidClientError) throw new ConnectorError("invalid_client", "The app no longer recognises this application.");
    if (e instanceof InvalidGrantError || e instanceof UnauthorizedClientError) throw new ConnectorError("invalid_grant", "The sign-in is no longer valid.");
    throw new Unavailable("refresh_unavailable", "Could not renew the sign-in just now.", spy.cause(), spy.retryAfterMs());
  }
  return toTokens(t, now, requested, refreshToken);
}

/**
 * RFC 7009. "ok" when the server answered 2xx. "unsupported" when it answered 400, which is how a server
 * says it doesn't revoke that kind of token (unsupported_token_type): trying again won't change that.
 */
export async function revoke(endpoint: string, client: OAuthClientInformationMixed, token: string, hint: "refresh_token" | "access_token", fetchFn: typeof fetch): Promise<"ok" | "unsupported" | "failed"> {
  const body = new URLSearchParams({ token, token_type_hint: hint });
  const headers: Record<string, string> = { accept: "application/json" };
  const secret = (client as { client_secret?: string }).client_secret;
  if (secret) headers.authorization = `Basic ${Buffer.from(`${encodeURIComponent(client.client_id)}:${encodeURIComponent(secret)}`).toString("base64")}`;
  else body.set("client_id", client.client_id);
  try {
    const res = await fetchFn(endpoint, { method: "POST", headers, body });
    if (res.status >= 200 && res.status < 300) return "ok";
    return res.status === 400 ? "unsupported" : "failed";
  } catch {
    return "failed";
  }
}
