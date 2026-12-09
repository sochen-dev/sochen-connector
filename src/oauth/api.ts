import { createHash, randomBytes } from "node:crypto";
import type { AuthorizationServerMetadata } from "@modelcontextprotocol/sdk/shared/auth.js";
import type { ApiApp, OAuth2Auth } from "../catalog/api.js";
import { spyFetch, Unavailable } from "../failure.js";
import { ConnectorError } from "../types.js";
import type { Tokens } from "./flow.js";
import type { ValidatedServer } from "./types.js";

/** An API app that signs in with OAuth 2.0. */
export type OAuthApiApp = ApiApp & { readonly auth: OAuth2Auth };
export const isOAuthApp = (app: { kind: string; auth?: { type: string } }): app is OAuthApiApp => app.kind === "api" && app.auth?.type === "oauth2";

/** The client an API app signs in with: supplied by the host, or by the person. Never part of the catalog. */
export interface OAuthClient {
  readonly id: string;
  readonly secret?: string;
}

/** No access token is trusted for longer than ten years, whatever the server says. */
const MAX_LIFETIME_S = 315_360_000;

/**
 * The endpoints an API app's catalog entry pins, in the shape a stored grant carries. There is no
 * discovery for API apps: a changed pin makes every grant unreadable (it is bound into the seal) and a person signs in again.
 */
export function pinnedServer(app: ApiApp): ValidatedServer {
  if (app.auth.type !== "oauth2") {
    // An API-key app has no authorization server: its pin is just the origin it talks to.
    const origin = new URL(app.baseUrl).origin;
    return { issuer: origin, authorizationEndpoint: origin, tokenEndpoint: origin, issRequired: false, cimdSupported: false, metadata: { issuer: origin } as AuthorizationServerMetadata };
  }
  const a = app.auth;
  const metadata = { issuer: new URL(a.authorizationEndpoint).origin, authorization_endpoint: a.authorizationEndpoint, token_endpoint: a.tokenEndpoint, ...(a.revocationEndpoint ? { revocation_endpoint: a.revocationEndpoint } : {}), response_types_supported: ["code"] } as AuthorizationServerMetadata;
  return {
    issuer: metadata.issuer,
    authorizationEndpoint: a.authorizationEndpoint,
    tokenEndpoint: a.tokenEndpoint,
    ...(a.revocationEndpoint ? { revocationEndpoint: a.revocationEndpoint } : {}),
    issRequired: false,
    cimdSupported: false,
    metadata,
  };
}

/** A short, non-secret fingerprint of a client id: grants remember which client issued them. */
export const clientFingerprint = (id: string) => createHash("sha256").update(`client\n${id}`).digest("hex").slice(0, 16);

export function authorizeUrl(app: OAuthApiApp, client: OAuthClient, redirectUri: string, state: string): { url: string; verifier?: string } {
  const a = app.auth;
  const u = new URL(a.authorizationEndpoint);
  const set = (k: string, v: string) => u.searchParams.set(k, v);
  for (const [k, v] of Object.entries(a.extraAuthParams ?? {})) set(k, v);
  set("response_type", "code");
  set("client_id", client.id);
  set("redirect_uri", redirectUri);
  set("state", state);
  if (a.style === "slack") set("user_scope", a.scopes.join(","));
  else set("scope", a.scopes.join(" "));
  let verifier: string | undefined;
  if (a.pkce) {
    verifier = randomBytes(48).toString("base64url");
    set("code_challenge", createHash("sha256").update(verifier).digest("base64url"));
    set("code_challenge_method", "S256");
  }
  return { url: u.toString(), ...(verifier ? { verifier } : {}) };
}

type Json = Record<string, any>;

async function postForm(app: OAuthApiApp, form: URLSearchParams, fetchFn: typeof fetch): Promise<{ status: number; json: Json | undefined }> {
  const res = await fetchFn(app.auth.tokenEndpoint, { method: "POST", headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded" }, body: form });
  let json: Json | undefined;
  try {
    const parsed = await res.json();
    json = parsed && typeof parsed === "object" ? (parsed as Json) : undefined;
  } catch {
    json = undefined;
  }
  return { status: res.status, json };
}

function withClient(form: URLSearchParams, client: OAuthClient): URLSearchParams {
  form.set("client_id", client.id);
  if (client.secret) form.set("client_secret", client.secret);
  return form;
}

/** Reads a token answer. `slack` answers keep the person's token under `authed_user` (and, after a refresh, at the top). */
function toTokens(app: OAuthApiApp, json: Json, now: number, previousRefresh: string | undefined, refreshing: boolean): Tokens {
  const src: Json = app.auth.style === "slack" && !refreshing ? (json.authed_user ?? {}) : json;
  const access = src.access_token;
  if (typeof access !== "string" || access.length === 0) throw new ConnectorError("token_invalid", "The app sent an unusable token.");
  if (app.auth.style !== "slack" && String(src.token_type ?? "").toLowerCase() !== "bearer") throw new ConnectorError("token_invalid", "The app sent an unusable token.");
  const refresh = typeof src.refresh_token === "string" && src.refresh_token ? src.refresh_token : previousRefresh;
  const expiresIn = src.expires_in;
  return {
    accessToken: access,
    ...(refresh ? { refreshToken: refresh } : {}),
    ...(typeof src.scope === "string" && src.scope ? { scope: String(src.scope).split(/[\s,]+/).filter(Boolean).join(" ") } : {}),
    expiresAt: typeof expiresIn === "number" && Number.isFinite(expiresIn) && expiresIn >= 1 ? now + Math.min(Math.floor(expiresIn), MAX_LIFETIME_S) * 1000 : null,
  };
}

/** The server's own error code, kept only when it looks like one. */
function codeOf(json: Json | undefined): string | undefined {
  const e = json?.error;
  const code = typeof e === "string" ? e : typeof e?.code === "string" ? e.code : undefined;
  return code && /^[A-Za-z0-9_.:-]{1,64}$/.test(code) ? code : undefined;
}

const DEAD_GRANT = new Set(["invalid_grant", "invalid_refresh_token", "token_revoked", "token_expired", "refresh_token_expired", "unauthorized_client", "access_denied"]);
const DEAD_CLIENT = new Set(["invalid_client", "invalid_client_id", "bad_client_secret", "unauthorized_client_secret"]);

export async function exchange(app: OAuthApiApp, client: OAuthClient, code: string, verifier: string | undefined, redirectUri: string, now: number, fetchFn: typeof fetch): Promise<Tokens> {
  const form = withClient(new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: redirectUri }), client);
  if (verifier) form.set("code_verifier", verifier);
  let answer: Awaited<ReturnType<typeof postForm>>;
  try {
    answer = await postForm(app, form, fetchFn);
  } catch {
    throw new ConnectorError("exchange_failed", "The app did not accept the sign-in.");
  }
  const err = codeOf(answer.json);
  if (answer.status >= 300 || !answer.json || answer.json.ok === false || err) {
    if (err && DEAD_CLIENT.has(err)) throw new ConnectorError("invalid_client", "The app does not recognise this application's client.");
    throw new ConnectorError("exchange_failed", "The app did not accept the sign-in.");
  }
  return toTokens(app, answer.json, now, undefined, false);
}

/** Throws "invalid_grant" when the refresh token is dead, "invalid_client" when the client no longer works, else a retryable error. */
export async function refresh(app: OAuthApiApp, client: OAuthClient, refreshToken: string, now: number, fetchFn: typeof fetch): Promise<Tokens> {
  const spy = spyFetch(fetchFn, () => now);
  let answer: Awaited<ReturnType<typeof postForm>>;
  try {
    answer = await postForm(app, withClient(new URLSearchParams({ grant_type: "refresh_token", refresh_token: refreshToken }), client), spy.fetch);
  } catch {
    throw new Unavailable("refresh_unavailable", "Could not renew the sign-in just now.", spy.cause(), spy.retryAfterMs());
  }
  const err = codeOf(answer.json);
  if (answer.status >= 500 || answer.status === 429 || !answer.json) throw new Unavailable("refresh_unavailable", "Could not renew the sign-in just now.", spy.cause(), spy.retryAfterMs());
  if (err || answer.json.ok === false || answer.status >= 300) {
    if (err && DEAD_CLIENT.has(err)) throw new ConnectorError("invalid_client", "The app does not recognise this application's client.");
    if (err && DEAD_GRANT.has(err)) throw new ConnectorError("invalid_grant", "The sign-in is no longer valid.");
    throw new Unavailable("refresh_unavailable", "Could not renew the sign-in just now.", spy.cause(), spy.retryAfterMs());
  }
  return toTokens(app, answer.json, now, refreshToken, true);
}

/** Revokes one token at the provider. "ok" when it is gone (or already gone), "failed" when trying again may help. No client credentials are needed. */
export async function revoke(auth: Pick<OAuth2Auth, "style">, endpoint: string, token: string, hint: "refresh_token" | "access_token", fetchFn: typeof fetch): Promise<"ok" | "unsupported" | "failed"> {
  try {
    if (auth.style === "slack") {
      const res = await fetchFn(endpoint, { method: "POST", headers: { accept: "application/json", authorization: `Bearer ${token}`, "content-type": "application/x-www-form-urlencoded" }, body: "" });
      if (res.status >= 500) return "failed";
      const json = (await res.json().catch(() => undefined)) as Json | undefined;
      // An already invalid token is as good as revoked.
      return json?.ok === true || ["invalid_auth", "token_revoked", "token_expired", "not_authed"].includes(String(json?.error)) ? "ok" : "failed";
    }
    const res = await fetchFn(endpoint, { method: "POST", headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ token, token_type_hint: hint }) });
    if (res.status >= 200 && res.status < 300) return "ok";
    return res.status === 400 ? "unsupported" : "failed";
  } catch {
    return "failed";
  }
}
