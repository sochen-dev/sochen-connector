import { randomBytes, randomUUID } from "node:crypto";
import type { OAuthClientInformationMixed } from "@modelcontextprotocol/sdk/shared/auth.js";
import { AuditWriter, type AuditEvent } from "./audit/index.js";
import { builtinCatalog, loadCatalog } from "./catalog/index.js";
import type { CatalogApp, CatalogAppInput } from "./catalog/schema.js";
import { createSealer, type KeyRingInput, type Sealer } from "./crypto/index.js";
import { createSafeFetch } from "./net/safe-fetch.js";
import { discoverServer, drifted, resourceOf } from "./oauth/discovery.js";
import * as flow from "./oauth/flow.js";
import type { GrantPayload, PendingPayload } from "./oauth/types.js";
import { decide as decidePolicy, type PolicyHooks, type PolicyInput, type PolicyResult } from "./policy/index.js";
import type { ClientRecord, PendingRecord, Store } from "./store/types.js";
import { assertPrincipal, AuthorizationRequiredError, ConnectorError, type Principal, samePrincipal } from "./types.js";

export interface ConnectorHooks extends PolicyHooks {
  /** False for a frozen or deleted account. Checked before every token is handed out and at the callback. */
  readonly isActive?: (principal: Principal) => boolean | Promise<boolean>;
  /** Called after a new connection, so the host can tell the person. Failures are ignored. */
  readonly onConnected?: (principal: Principal, app: CatalogApp) => void | Promise<void>;
}

export interface Limits {
  /** Sign-ins one person may start per hour. Default 10. */
  readonly pendingPerPrincipalPerHour?: number;
  /** Sign-ins one person may have open (unfinished, unexpired) at once. Default 5. */
  readonly openPendingPerPrincipal?: number;
  /** Sign-ins started across everyone per minute. Default 300. */
  readonly pendingGlobalPerMinute?: number;
  /** Client registrations per authorization server per hour, across everyone. Default 30. */
  readonly registrationsPerIssuerPerHour?: number;
  /** Client registrations one person may cause per hour. Default 5. */
  readonly registrationsPerPrincipalPerHour?: number;
}

export interface ConnectorConfig {
  /** The host's public origin, e.g. "https://app.example.com". */
  readonly baseUrl: string;
  /** Default "/api/connector/callback". */
  readonly callbackPath?: string;
  /** Default "/api/connector/start". */
  readonly startPath?: string;
  readonly keys: KeyRingInput;
  readonly store: Store;
  readonly catalog?: readonly CatalogApp[] | readonly CatalogAppInput[];
  readonly hooks?: ConnectorHooks;
  readonly client?: Partial<flow.ClientIdentity>;
  readonly limits?: Limits;
  /** Audit rows older than this many days are removed by `purge()`. Default 365. */
  readonly auditRetentionDays?: number;
  readonly onAuditError?: (errorName: string) => void;
  /** Tests only: plain http to loopback. Refused when NODE_ENV is "production". */
  readonly allowInsecureLocalhost?: boolean;
  readonly now?: () => number;
}

export interface AccessToken {
  readonly token: string;
  readonly expiresAt?: number;
}

export type CallbackOutcome = { readonly kind: "redirect"; readonly location: string } | { readonly kind: "error" };

const PENDING_TTL_MS = 15 * 60_000;
const LEASE_MS = 15_000;
/**
 * One deadline covers a whole refresh: discovery, the client lookup and the token call share it.
 * It is well inside the 15 s lease, so the holder has stopped (and can still write back under its
 * lease) before anyone else may take the lease over.
 */
const REFRESH_DEADLINE_MS = 8_000;
const RENEW_EARLY_MS = 60_000;
const HOUR = 3_600_000;
/** Codes a provider may send as `error`. Anything else becomes "server_error". Free text is never kept. */
const PROVIDER_ERRORS = new Set(["access_denied", "invalid_request", "unauthorized_client", "unsupported_response_type", "invalid_scope", "server_error", "temporarily_unavailable"]);

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const b64u = (n: number) => randomBytes(n).toString("base64url");

const withDeadline = (fetchFn: typeof fetch, ms: number): typeof fetch => withSignal(fetchFn, AbortSignal.timeout(ms));

function withSignal(fetchFn: typeof fetch, signal: AbortSignal): typeof fetch {
  return ((input: string | URL | Request, init?: RequestInit) => fetchFn(input, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, signal]) : signal })) as typeof fetch;
}

export class Connector {
  readonly catalog: readonly CatalogApp[];
  readonly redirectUri: string;
  readonly startPath: string;
  readonly callbackPath: string;
  readonly baseOrigin: string;
  readonly allowInsecureLocalhost: boolean;

  private readonly store: Store;
  private readonly sealer: Sealer;
  private readonly hooks: ConnectorHooks;
  private readonly now: () => number;
  private readonly audit: AuditWriter;
  private readonly limits: Required<Limits>;
  private readonly identity: flow.ClientIdentity;
  private readonly discoveryFetch: typeof fetch;
  private readonly strictFetch: typeof fetch;
  private readonly baseUrl: string;
  private readonly retentionDays: number;
  private readonly serial = new Map<string, Promise<unknown>>();

  constructor(config: ConnectorConfig) {
    this.allowInsecureLocalhost = config.allowInsecureLocalhost === true;
    if (this.allowInsecureLocalhost && process.env.NODE_ENV === "production") throw new ConnectorError("config_invalid", "allowInsecureLocalhost cannot be used in production.");
    let base: URL;
    try {
      base = new URL(config.baseUrl);
    } catch {
      throw new ConnectorError("config_invalid", "baseUrl is not a URL.");
    }
    if (base.protocol !== "https:" && !(this.allowInsecureLocalhost && base.protocol === "http:")) throw new ConnectorError("config_invalid", "baseUrl must be https.");
    this.baseOrigin = base.origin;
    this.baseUrl = base.origin;
    this.callbackPath = config.callbackPath ?? "/api/connector/callback";
    this.startPath = config.startPath ?? "/api/connector/start";
    for (const p of [this.callbackPath, this.startPath]) if (!p.startsWith("/") || p.includes("?") || p.includes("#")) throw new ConnectorError("config_invalid", "Paths must start with / and have no query.");
    this.redirectUri = `${this.baseUrl}${this.callbackPath}`;
    this.store = config.store;
    this.sealer = createSealer(config.keys);
    this.hooks = config.hooks ?? {};
    this.now = config.now ?? Date.now;
    this.audit = new AuditWriter(this.store, this.now, config.onAuditError);
    this.catalog = loadCatalog((config.catalog ?? builtinCatalog) as readonly CatalogAppInput[], { allowInsecureLocalhost: this.allowInsecureLocalhost });
    this.limits = {
      pendingPerPrincipalPerHour: config.limits?.pendingPerPrincipalPerHour ?? 10,
      openPendingPerPrincipal: config.limits?.openPendingPerPrincipal ?? 5,
      pendingGlobalPerMinute: config.limits?.pendingGlobalPerMinute ?? 300,
      registrationsPerIssuerPerHour: config.limits?.registrationsPerIssuerPerHour ?? 30,
      registrationsPerPrincipalPerHour: config.limits?.registrationsPerPrincipalPerHour ?? 5,
    };
    this.identity = { name: "Sochen", ...config.client };
    this.retentionDays = config.auditRetentionDays ?? 365;
    const opts = { allowInsecureLocalhost: this.allowInsecureLocalhost };
    this.discoveryFetch = createSafeFetch({ ...opts, followRedirects: true });
    this.strictFetch = createSafeFetch({ ...opts, followRedirects: false });
  }

  app(id: string): CatalogApp {
    const app = this.catalog.find((a) => a.id === id);
    if (!app) throw new ConnectorError("app_unknown", "That app is not in the catalog.");
    return app;
  }

  startUrl(pendingId: string): string {
    return `${this.baseUrl}${this.startPath}?p=${encodeURIComponent(pendingId)}`;
  }

  // ---- sealing contexts ----
  private grantFields = (p: Principal, app: CatalogApp) => [p.issuer, p.id, app.id, app.url, app.issuer];
  private pendingFields = (p: Principal, appId: string, pendingId: string) => [p.issuer, p.id, appId, pendingId];
  private clientFields = (issuer: string, redirectUri: string) => [issuer, redirectUri];
  private revocationFields = (p: Principal, appId: string, id: string) => [p.issuer, p.id, appId, id];

  private async active(p: Principal): Promise<boolean> {
    if (!this.hooks.isActive) return true;
    try {
      return (await this.hooks.isActive(p)) === true;
    } catch {
      return false;
    }
  }

  private async exclusive<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.serial.get(key) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    const tail = run.catch(() => undefined);
    this.serial.set(key, tail);
    try {
      return await run;
    } finally {
      if (this.serial.get(key) === tail) this.serial.delete(key);
    }
  }

  private async limit(key: string, windowMs: number, max: number): Promise<void> {
    if ((await this.store.bumpCounter(key, windowMs, this.now())) > max) throw new ConnectorError("rate_limited", "Too many sign-in attempts. Try again later.", true);
  }

  // ---- policy ----
  /** Decides one tool call and records the decision (never its arguments). */
  async decide(input: PolicyInput): Promise<PolicyResult> {
    const result = await decidePolicy(input, this.hooks);
    await this.audit.write({ type: "tool_decision", principal: input.principal, appId: input.app.id, tool: input.toolName, risk: result.risk, decision: result.decision });
    return result;
  }

  async record(event: AuditEvent): Promise<void> {
    await this.audit.write(event);
  }

  // ---- sign-in ----
  /**
   * Starts a sign-in. Returns the connector's own start URL for the person to open; the
   * authorization server's URL is only ever reached through it, by the right person.
   * `callbackPathPrefix` pins where on this host eve's callback may live.
   */
  async beginSignIn(args: { principal: Principal; appId: string; callbackUrl: string; callbackPathPrefix?: string }): Promise<{ pendingId: string; startUrl: string; expiresAt: number }> {
    const { principal } = args;
    assertPrincipal(principal);
    const app = this.app(args.appId);
    if (!(await this.active(principal))) throw new ConnectorError("account_inactive", "This account can't connect apps right now.");

    let cb: URL;
    try {
      cb = new URL(args.callbackUrl);
    } catch {
      throw new ConnectorError("callback_invalid", "Bad callback.");
    }
    if (cb.origin !== this.baseOrigin || cb.username || cb.password || cb.hash || (args.callbackPathPrefix && !cb.pathname.startsWith(args.callbackPathPrefix))) {
      throw new ConnectorError("callback_invalid", "Bad callback.");
    }

    const who = flow.sha256(JSON.stringify([principal.issuer, principal.id]));
    const now = this.now();
    // One person's limits come first: an attempt they are refused for never counts against everyone else's.
    if ((await this.store.countPendingSince(principal, now - PENDING_TTL_MS)) >= this.limits.openPendingPerPrincipal) {
      throw new ConnectorError("rate_limited", "Too many sign-ins are open. Finish or wait.", true);
    }
    await this.limit(`pending:p:${who}`, HOUR, this.limits.pendingPerPrincipalPerHour);
    await this.limit("pending:global", 60_000, this.limits.pendingGlobalPerMinute);

    const server = await discoverServer(app, { fetch: this.discoveryFetch, allowInsecureLocalhost: this.allowInsecureLocalhost });
    const scope = app.scopes?.join(" ");
    const { key: clientKey, info } = await this.ensureClient(app, server, principal, who, scope);
    const resource = resourceOf(app);
    const pendingId = b64u(16);
    const state = b64u(32);
    const { url, verifier } = await flow.authorizeUrl(server, info, this.redirectUri, state, resource, scope);
    const target = new URL(url);
    if (target.origin !== new URL(server.authorizationEndpoint).origin) throw new ConnectorError("endpoint_origin", "Bad authorization address.");

    const payload: PendingPayload = { v: 1, verifier, authorizeUrl: url, callbackUrl: cb.toString(), clientKey, server, resource, ...(scope ? { scope } : {}) };
    await this.store.insertPending({
      id: pendingId,
      principal,
      appId: app.id,
      stateHash: flow.sha256(state),
      sealed: this.sealer.seal("pending", this.pendingFields(principal, app.id, pendingId), JSON.stringify(payload)),
      status: "created",
      nonceHash: null,
      outcome: null,
      createdAt: now,
      expiresAt: now + PENDING_TTL_MS,
    });
    await this.audit.write({ type: "signin_started", principal, appId: app.id });
    return { pendingId, startUrl: this.startUrl(pendingId), expiresAt: now + PENDING_TTL_MS };
  }

  /** Reads the shared registration. `info` is set only when it is present, readable, marked alive and not expired. */
  private async readClient(key: string, issuer: string): Promise<{ rec: ClientRecord | undefined; info: OAuthClientInformationMixed | undefined }> {
    const rec = await this.store.getClient(key);
    if (!rec) return { rec, info: undefined };
    try {
      const info = JSON.parse(this.sealer.open("client", this.clientFields(issuer, this.redirectUri), rec.sealed)) as OAuthClientInformationMixed & { dead?: boolean; client_secret_expires_at?: number };
      if (info.dead === true || (info.client_secret_expires_at && info.client_secret_expires_at * 1000 <= this.now())) return { rec, info: undefined };
      return { rec, info };
    } catch {
      return { rec, info: undefined };
    }
  }

  /**
   * The shared registration for this server, registering (or re-registering) when there is none
   * that works. A record that is dead, expired or unreadable is replaced by compare-and-set on the
   * value that was read, so two instances can't clobber each other's new registration.
   */
  private async ensureClient(app: CatalogApp, server: PendingPayload["server"], principal: Principal, who: string, scope: string | undefined): Promise<{ key: string; info: OAuthClientInformationMixed }> {
    const key = flow.clientKeyOf(server.issuer, this.redirectUri);
    const fields = this.clientFields(server.issuer, this.redirectUri);
    const existing = await this.readClient(key, server.issuer);
    if (existing.info) return { key, info: existing.info };

    // Registration is serialized per authorization server, and counted.
    return this.exclusive(`register:${server.issuer}`, async () => {
      const again = await this.readClient(key, server.issuer);
      if (again.info) return { key, info: again.info };
      let info: OAuthClientInformationMixed;
      if (this.identity.metadataUrl && server.cimdSupported && (this.identity.metadataUrl.startsWith("https://") || this.allowInsecureLocalhost)) {
        info = { client_id: this.identity.metadataUrl };
      } else {
        // The person's own limit first, then the server-wide one.
        await this.limit(`register:p:${who}`, HOUR, this.limits.registrationsPerPrincipalPerHour);
        await this.limit(`register:i:${flow.sha256(server.issuer)}`, HOUR, this.limits.registrationsPerIssuerPerHour);
        info = await flow.register(server, this.identity, this.redirectUri, scope, this.strictFetch);
      }
      const sealed = this.sealer.seal("client", fields, JSON.stringify(info));
      if (again.rec) {
        if (!(await this.store.updateClientSealed(key, again.rec.sealed, sealed))) {
          const won = await this.readClient(key, server.issuer); // another instance replaced it first
          if (won.info) return { key, info: won.info };
          throw new ConnectorError("registration_failed", "The app's registration could not be saved. Try again.", true);
        }
        return { key, info };
      }
      await this.store.insertClient({ key, issuer: server.issuer, redirectUri: this.redirectUri, sealed, createdAt: this.now() });
      const stored = await this.readClient(key, server.issuer); // ours, or another instance's if it got there first
      if (!stored.info) throw new ConnectorError("registration_failed", "The app's registration could not be saved. Try again.", true);
      return { key, info: stored.info };
    });
  }

  /** The registration no longer works at the server. Marks it dead (compare-and-set on what was used) so the next sign-in registers a new one. */
  private async markClientDead(key: string, issuer: string, usedSealed: string): Promise<void> {
    const dead = this.sealer.seal("client", this.clientFields(issuer, this.redirectUri), JSON.stringify({ dead: true, at: this.now() }));
    await this.store.updateClientSealed(key, usedSealed, dead);
  }

  /** What the start page may show about a pending sign-in. Never any secret. */
  async inspectPending(pendingId: string): Promise<{ app: CatalogApp; principal: Principal; status: PendingRecord["status"] } | undefined> {
    const p = await this.store.getPending(pendingId);
    if (!p || this.now() >= p.expiresAt) return undefined;
    const app = this.catalog.find((a) => a.id === p.appId);
    return app ? { app, principal: p.principal, status: p.status } : undefined;
  }

  /**
   * The interstitial path: remember which browser was shown the page, and return the nonce to put
   * in its form and cookie. The first browser's nonce is kept until it is used or the sign-in
   * expires: a second visit only gets the page back if it carries that browser's cookie (a reload),
   * so someone else opening the link later can't replace it. Undefined when the page can't be shown.
   */
  async rememberBrowser(pendingId: string, fresh: string, cookieNonce?: string): Promise<string | undefined> {
    const p = await this.store.getPending(pendingId);
    if (!p || this.now() >= p.expiresAt || p.status !== "created") return undefined;
    if (p.nonceHash === null) {
      return (await this.store.transitionPending(pendingId, ["created"], { status: "created", nonceHash: flow.sha256(fresh) }, null)) ? fresh : undefined;
    }
    return cookieNonce && flow.sha256(cookieNonce) === p.nonceHash ? cookieNonce : undefined;
  }

  /**
   * Single use: moves the sign-in to "started", binds it to this browser's nonce, and returns the
   * authorization server's URL to send the browser to. The caller has already checked the person.
   * With `mustMatchRemembered` (the confirm page's Continue button) the sign-in also records that
   * it was confirmed without a session, which is what lets the callback accept a browser with none.
   */
  async startInBrowser(pendingId: string, nonce: string, opts: { mustMatchRemembered?: boolean } = {}): Promise<string> {
    const p = await this.store.getPending(pendingId);
    if (!p || this.now() >= p.expiresAt || p.status !== "created") throw new ConnectorError("pending_invalid", "This sign-in link can't be used.");
    if (!(await this.active(p.principal))) throw new ConnectorError("account_inactive", "This account can't connect apps right now.");
    const hash = flow.sha256(nonce);
    if (opts.mustMatchRemembered && p.nonceHash !== hash) throw new ConnectorError("pending_invalid", "This sign-in link can't be used.");
    const payload = this.openPending(p);
    const sealed = opts.mustMatchRemembered ? this.sealer.seal("pending", this.pendingFields(p.principal, p.appId, p.id), JSON.stringify({ ...payload, confirmedWithoutSession: true })) : undefined;
    if (!(await this.store.transitionPending(pendingId, ["created"], { status: "started", nonceHash: hash, ...(sealed ? { sealed } : {}) }))) throw new ConnectorError("pending_invalid", "This sign-in link can't be used.");
    return payload.authorizeUrl;
  }

  private openPending(p: PendingRecord): PendingPayload {
    try {
      return JSON.parse(this.sealer.open("pending", this.pendingFields(p.principal, p.appId, p.id), p.sealed)) as PendingPayload;
    } catch {
      throw new ConnectorError("pending_invalid", "This sign-in link can't be used.");
    }
  }

  /**
   * The authorization server sent the browser back. `cookieNonce` is the nonce from this browser's
   * cookie and `browserPrincipal` is who the host says is in the browser. Returns where to send
   * the browser (eve's callback, with only the pending id) or "error" for a static error page:
   * an unknown, expired or already-used `state` never gets a redirect.
   */
  async handleCallback(query: URLSearchParams, browser: { cookieNonce?: string; principal: Principal | null }): Promise<CallbackOutcome> {
    const state = query.get("state");
    if (!state || state.length > 200) return { kind: "error" };
    const p = await this.store.getPendingByStateHash(flow.sha256(state));
    if (!p || this.now() >= p.expiresAt) return { kind: "error" };
    // Consumes the state: a second arrival finds the sign-in no longer "started".
    if (!(await this.store.transitionPending(p.id, ["started"], { status: "completing" }))) return { kind: "error" };

    let payload: PendingPayload;
    try {
      payload = this.openPending(p);
    } catch {
      await this.store.transitionPending(p.id, ["completing"], { status: "failed", outcome: "pending_invalid" });
      return { kind: "error" };
    }
    const done = async (outcome: string | null): Promise<CallbackOutcome> => {
      if (outcome) {
        await this.store.transitionPending(p.id, ["completing"], { status: "failed", outcome });
        await this.audit.write({ type: "signin_failed", principal: p.principal, appId: p.appId, code: outcome });
      }
      const to = new URL(payload.callbackUrl);
      to.searchParams.set("connector", p.id);
      return { kind: "redirect", location: to.toString() };
    };

    if (!browser.cookieNonce || flow.sha256(browser.cookieNonce) !== p.nonceHash) return done("browser_mismatch");
    // Someone signed in to the host must be the person; a browser with no session is accepted only
    // for a sign-in the person confirmed on the start page in that same browser.
    if (browser.principal ? !samePrincipal(browser.principal, p.principal) : payload.confirmedWithoutSession !== true) return done("principal_mismatch");
    if (!(await this.active(p.principal))) return done("account_inactive");

    const providerError = query.get("error");
    if (providerError) return done(PROVIDER_ERRORS.has(providerError) ? providerError : "server_error");

    const iss = query.get("iss");
    if ((payload.server.issRequired && iss === null) || (iss !== null && iss !== payload.server.issuer)) return done("iss_mismatch");
    const code = query.get("code");
    if (!code || code.length > 4096) return done("invalid_response");

    const app = this.catalog.find((a) => a.id === p.appId);
    if (!app) return done("app_unknown");
    let tokens: flow.Tokens;
    let info: OAuthClientInformationMixed;
    try {
      info = (await this.loadClient(payload.clientKey, payload.server.issuer)).info;
      tokens = await flow.exchange(payload.server, info, code, payload.verifier, this.redirectUri, payload.resource, app.scopes, this.now(), withDeadline(this.strictFetch, 10_000));
    } catch (e) {
      // The server did issue tokens, but we refuse them: they are revoked, not just dropped.
      if (e instanceof flow.TokensRefused) await this.revokeIssued(p.principal, app, payload, e.tokens);
      return done(e instanceof ConnectorError && /^[a-z_]+$/.test(e.code) ? e.code : "exchange_failed");
    }

    const grant: GrantPayload = { v: 1, accessToken: tokens.accessToken, ...(tokens.refreshToken ? { refreshToken: tokens.refreshToken } : {}), ...(tokens.scope ? { scope: tokens.scope } : {}), server: payload.server, resource: payload.resource, clientId: info.client_id };
    const now = this.now();
    const record = {
      principal: p.principal,
      appId: app.id,
      sealed: this.sealer.seal("grant", this.grantFields(p.principal, app), JSON.stringify(grant)),
      expiresAt: tokens.expiresAt,
      scopes: (tokens.scope ?? payload.scope ?? "").split(/\s+/).filter(Boolean),
      clientKey: payload.clientKey,
      writtenBy: p.id,
      createdAt: now,
      updatedAt: now,
    };
    // The sign-in is marked done first: if it was purged meanwhile (the account was deleted) that
    // fails and nothing is stored. Only then is the grant written, replacing an older one by compare-and-set.
    let stored = false;
    if (await this.store.transitionPending(p.id, ["completing"], { status: "succeeded" })) {
      try {
        stored = await this.storeGrant(p.principal, app, record);
      } catch {
        stored = false;
      }
      if (!stored) await this.store.transitionPending(p.id, ["succeeded"], { status: "failed", outcome: "store_failed" });
    }
    if (!stored) {
      await this.revokeIssued(p.principal, app, payload, tokens);
      return done("store_failed");
    }
    await this.audit.write({ type: "signin_completed", principal: p.principal, appId: app.id });
    if (this.hooks.onConnected) {
      try {
        await this.hooks.onConnected(p.principal, app);
      } catch {
        /* the host's notification must not undo the sign-in */
      }
    }
    return done(null);
  }

  /** The shared registration as stored, with the sealed value it came from (so a failure can mark exactly that one dead). */
  private async loadClient(key: string, issuer: string): Promise<{ info: OAuthClientInformationMixed; sealed: string }> {
    const { rec, info } = await this.readClient(key, issuer);
    if (!rec) throw new ConnectorError("client_missing", "Registration is missing.");
    if (!info) throw new ConnectorError("client_dead", "Registration is no longer usable.");
    return { info, sealed: rec.sealed };
  }

  /**
   * Writes the grant: a new one when there is none, otherwise it replaces the existing one under
   * that grant's lease by compare-and-set, and the old tokens are revoked. Nothing is overwritten
   * blindly and no one else's lease is cleared. False when the sign-in was purged meanwhile.
   */
  private async storeGrant(principal: Principal, app: CatalogApp, record: Parameters<Store["insertGrant"]>[0]): Promise<boolean> {
    const deadline = this.now() + LEASE_MS + 3_000;
    for (let attempt = 0; attempt < 6; attempt += 1) {
      if (await this.store.insertGrant(record)) return true;
      if (!(await this.store.getGrant(principal, app.id))) {
        // No grant, yet the insert was refused: the sign-in no longer exists, or a grant came and went.
        if ((await this.store.getPending(record.writtenBy))?.status !== "succeeded") return false;
        continue;
      }
      const owner = randomUUID();
      let leased = await this.store.acquireLease(principal, app.id, owner, this.now(), LEASE_MS);
      while (!leased) {
        if (!(await this.store.getGrant(principal, app.id))) break;
        if (this.now() > deadline) return false;
        await sleep(60);
        leased = await this.store.acquireLease(principal, app.id, owner, this.now(), LEASE_MS);
      }
      if (!leased) continue;
      const old = this.openGrant(principal, app, leased.sealed);
      if (await this.store.casReplaceGrant(principal, app.id, { version: leased.version, owner }, record)) {
        await this.audit.write({ type: "grant_replaced", principal, appId: app.id });
        if (old) await this.revokeAll(principal, app, old, leased.clientKey);
        return true;
      }
      await this.store.releaseLease(principal, app.id, owner);
      if ((await this.store.getPending(record.writtenBy))?.status !== "succeeded") return false;
    }
    return false;
  }

  /** Revokes tokens the server issued that we won't keep. A refresh token we already hold is never revoked here. */
  private async revokeIssued(principal: Principal, app: CatalogApp, base: { server: GrantPayload["server"]; resource: string; clientKey?: string }, tokens: flow.Tokens, clientKey?: string, keepRefresh?: string): Promise<void> {
    const refreshToken = tokens.refreshToken && tokens.refreshToken !== keepRefresh ? tokens.refreshToken : undefined;
    const payload: GrantPayload = { v: 1, accessToken: tokens.accessToken, ...(refreshToken ? { refreshToken } : {}), server: base.server, resource: base.resource };
    try {
      await this.revokeAll(principal, app, payload, clientKey ?? base.clientKey!);
    } catch {
      /* best effort: the sign-in has already failed */
    }
  }

  /**
   * Called when eve resumes after the browser round trip. Trusts only what the callback stored for
   * this person: the query parameters eve was given are not used beyond finding the record.
   */
  async completeSignIn(args: { principal: Principal; appId: string; pendingId: string }): Promise<AccessToken> {
    assertPrincipal(args.principal);
    const fail = (code: string, retryable = true): never => {
      throw new ConnectorError(code, "The sign-in did not complete.", retryable);
    };
    const p = typeof args.pendingId === "string" ? await this.store.getPendingFor(args.principal, args.pendingId) : undefined;
    if (!p || p.appId !== args.appId) return fail("pending_not_found");
    if (this.now() >= p.expiresAt) return fail("expired");
    if (p.status === "failed") return fail(p.outcome ?? "failed", p.outcome !== "access_denied");
    if (p.status !== "succeeded") return fail("not_completed");
    const grant = await this.store.getGrant(args.principal, args.appId);
    if (!grant || grant.writtenBy !== p.id) return fail("grant_missing");
    return this.getAccessToken(args.principal, args.appId);
  }

  // ---- tokens ----
  private openGrant(principal: Principal, app: CatalogApp, sealed: string): GrantPayload | undefined {
    try {
      return JSON.parse(this.sealer.open("grant", this.grantFields(principal, app), sealed)) as GrantPayload;
    } catch {
      return undefined;
    }
  }

  private fresh(expiresAt: number | null): boolean {
    return expiresAt === null || expiresAt - RENEW_EARLY_MS > this.now();
  }

  /**
   * A current access token, renewed when it is about to lapse. Throws AuthorizationRequiredError
   * when there is no usable sign-in. Refresh runs under a short lease (no transaction is held
   * across the network), and every write is compare-and-set.
   */
  async getAccessToken(principal: Principal, appId: string): Promise<AccessToken> {
    assertPrincipal(principal);
    const app = this.app(appId);
    if (!(await this.active(principal))) throw new ConnectorError("account_inactive", "This account can't use connected apps right now.");
    const deadline = this.now() + LEASE_MS + 3_000;
    const owner = randomUUID();
    for (;;) {
      const grant = await this.store.getGrant(principal, appId);
      if (!grant) throw new AuthorizationRequiredError(appId);
      const payload = this.openGrant(principal, app, grant.sealed);
      // Unreadable (changed catalog URL or issuer, wrong key, tampering): the person signs in again.
      if (!payload) throw new AuthorizationRequiredError(appId);
      if (this.fresh(grant.expiresAt)) return { token: payload.accessToken, ...(grant.expiresAt !== null ? { expiresAt: grant.expiresAt } : {}) };

      const leased = await this.store.acquireLease(principal, appId, owner, this.now(), LEASE_MS);
      if (!leased) {
        if (this.now() > deadline) throw new ConnectorError("refresh_busy", "Renewing the sign-in is taking too long.", true);
        await sleep(60);
        continue;
      }
      try {
        const current = this.openGrant(principal, app, leased.sealed);
        if (!current) {
          await this.store.casDeleteGrant(principal, appId, { owner, version: leased.version });
          throw new AuthorizationRequiredError(appId);
        }
        if (this.fresh(leased.expiresAt)) {
          await this.store.releaseLease(principal, appId, owner);
          return { token: current.accessToken, ...(leased.expiresAt !== null ? { expiresAt: leased.expiresAt } : {}) };
        }
        if (!current.refreshToken) {
          await this.dropGrant(principal, app, { owner, version: leased.version }, "no_refresh_token");
          throw new AuthorizationRequiredError(appId);
        }
        let tokens: flow.Tokens;
        let server = current.server;
        let usedClient: string | undefined;
        // One deadline for the whole refresh, so it ends well inside the lease.
        const deadlineSignal = AbortSignal.timeout(REFRESH_DEADLINE_MS);
        try {
          const found = await discoverServer(app, { fetch: withSignal(this.discoveryFetch, deadlineSignal), allowInsecureLocalhost: this.allowInsecureLocalhost });
          if (drifted(current.server, found)) throw new ConnectorError("server_drift", "The app's sign-in server changed.");
          server = found;
          const client = await this.loadClient(leased.clientKey, current.server.issuer);
          usedClient = client.sealed;
          // The shared registration was replaced since this grant was made: its refresh token belongs to the old one.
          if (current.clientId && client.info.client_id !== current.clientId) throw new ConnectorError("client_replaced", "The app's registration was replaced.");
          tokens = await flow.refresh(server, client.info, current.refreshToken, current.resource, app.scopes, this.now(), withSignal(this.strictFetch, deadlineSignal));
        } catch (e) {
          if (e instanceof flow.TokensRefused) await this.revokeIssued(principal, app, { server, resource: current.resource }, e.tokens, leased.clientKey, current.refreshToken);
          const code = e instanceof ConnectorError ? e.code : "refresh_unavailable";
          await this.audit.write({ type: "refresh_failed", principal, appId, code });
          // Only a real refusal ends a grant: the refresh token is dead, the server changed under it, or its client is gone for good.
          if (code === "invalid_grant" || code === "server_drift" || code === "client_missing") {
            await this.dropGrant(principal, app, { owner, version: leased.version }, code);
            throw new AuthorizationRequiredError(appId);
          }
          // The server no longer knows the shared registration (or it was replaced or is unreadable). The grant stays
          // until a new sign-in replaces it, and everyone's next sign-in registers afresh. Only the people whose
          // refresh tokens belonged to that registration are asked to sign in again.
          if (code === "invalid_client" || code === "client_dead" || code === "client_replaced") {
            if (code === "invalid_client" && usedClient) await this.markClientDead(leased.clientKey, current.server.issuer, usedClient).catch(() => undefined);
            await this.store.releaseLease(principal, appId, owner);
            throw new AuthorizationRequiredError(appId);
          }
          // Anything else (a network error, metadata that doesn't match, a refused scope) may pass: keep the grant and try later.
          await this.store.releaseLease(principal, appId, owner);
          throw new ConnectorError("refresh_unavailable", "Could not renew the sign-in just now.", true);
        }
        const next: GrantPayload = { ...current, accessToken: tokens.accessToken, ...(tokens.refreshToken ? { refreshToken: tokens.refreshToken } : {}), ...(tokens.scope ? { scope: tokens.scope } : {}), server };
        const ok = await this.store.casUpdateGrant(principal, appId, { version: leased.version, owner }, {
          sealed: this.sealer.seal("grant", this.grantFields(principal, app), JSON.stringify(next)),
          expiresAt: tokens.expiresAt,
          ...(tokens.scope ? { scopes: tokens.scope.split(/\s+/).filter(Boolean) } : {}),
        });
        if (!ok) {
          // The grant was replaced or deleted while we refreshed. What the server just issued is revoked, not dropped.
          await this.revokeIssued(principal, app, { server, resource: current.resource }, tokens, leased.clientKey, current.refreshToken);
          continue; // start over from what is stored now
        }
        await this.audit.write({ type: "refresh", principal, appId });
        return { token: tokens.accessToken, ...(tokens.expiresAt !== null ? { expiresAt: tokens.expiresAt } : {}) };
      } catch (e) {
        if (!(e instanceof AuthorizationRequiredError) && !(e instanceof ConnectorError)) {
          await this.store.releaseLease(principal, appId, owner).catch(() => undefined);
          throw new ConnectorError("refresh_unavailable", "Could not renew the sign-in just now.", true);
        }
        throw e;
      }
    }
  }

  /** Deletes the grant under a held lease (compare-and-set), audits, and queues revocation of what it held. */
  private async dropGrant(principal: Principal, app: CatalogApp, lease: { owner: string; version: number }, code: string): Promise<boolean> {
    const rec = await this.store.getGrant(principal, app.id);
    const payload = rec ? this.openGrant(principal, app, rec.sealed) : undefined;
    const deleted = await this.store.casDeleteGrant(principal, app.id, lease);
    if (!deleted) return false;
    await this.audit.write({ type: "grant_expired", principal, appId: app.id, code });
    if (payload) await this.revokeAll(principal, app, payload, rec!.clientKey);
    return true;
  }

  /** The server rejected the access token (eve calls this from `evict`): the next use must refresh. */
  async invalidate(principal: Principal, appId: string): Promise<void> {
    assertPrincipal(principal);
    this.app(appId);
    await this.store.expireGrant(principal, appId);
  }

  // ---- revoke and delete ----
  private async revokeAll(principal: Principal, app: CatalogApp, payload: GrantPayload, clientKey: string): Promise<void> {
    const endpoint = payload.server.revocationEndpoint;
    if (!endpoint) return;
    const item = { endpoint, issuer: payload.server.issuer, clientKey, refreshToken: payload.refreshToken, accessToken: payload.accessToken };
    if (!(await this.tryRevoke(item))) {
      const id = randomUUID();
      await this.store.enqueueRevocation({ id, principal, appId: app.id, sealed: this.sealer.seal("revocation", this.revocationFields(principal, app.id, id), JSON.stringify(item)), attempts: 1, nextAt: this.now() + 60_000, createdAt: this.now() });
      await this.audit.write({ type: "revoke_failed", principal, appId: app.id, code: "queued" });
    } else {
      await this.audit.write({ type: "revoke", principal, appId: app.id });
    }
  }

  private async tryRevoke(item: { endpoint: string; issuer: string; clientKey: string; refreshToken?: string; accessToken: string }): Promise<boolean> {
    try {
      const client = (await this.loadClient(item.clientKey, item.issuer)).info;
      const f = withDeadline(this.strictFetch, 5_000);
      let ok = true;
      if (item.refreshToken) ok = (await flow.revoke(item.endpoint, client, item.refreshToken, "refresh_token", f)) && ok;
      ok = (await flow.revoke(item.endpoint, client, item.accessToken, "access_token", withDeadline(this.strictFetch, 5_000))) && ok;
      return ok;
    } catch {
      return false;
    }
  }

  /** Retries queued revocations. Call it now and then (a cron job). Gives up after 6 tries. */
  async processRevocations(limit = 50): Promise<{ done: number; retried: number; gaveUp: number }> {
    const out = { done: 0, retried: 0, gaveUp: 0 };
    for (const r of await this.store.dueRevocations(this.now(), limit)) {
      let item: Parameters<Connector["tryRevoke"]>[0];
      try {
        item = JSON.parse(this.sealer.open("revocation", this.revocationFields(r.principal, r.appId, r.id), r.sealed));
      } catch {
        await this.store.deleteRevocation(r.id);
        out.gaveUp += 1;
        continue;
      }
      if (await this.tryRevoke(item)) {
        await this.store.deleteRevocation(r.id);
        await this.audit.write({ type: "revoke", principal: r.principal, appId: r.appId });
        out.done += 1;
      } else if (r.attempts >= 6) {
        await this.store.deleteRevocation(r.id);
        await this.audit.write({ type: "revoke_failed", principal: r.principal, appId: r.appId, code: "gave_up" });
        out.gaveUp += 1;
      } else {
        await this.store.rescheduleRevocation(r.id, r.attempts + 1, this.now() + Math.min(HOUR, 60_000 * 2 ** r.attempts));
        out.retried += 1;
      }
    }
    return out;
  }

  /** Deletes the grant locally first, then revokes at the server (best effort, retried from a queue). */
  async disconnect(principal: Principal, appId: string): Promise<boolean> {
    assertPrincipal(principal);
    const app = this.app(appId);
    const owner = randomUUID();
    const deadline = this.now() + LEASE_MS + 3_000;
    let leased = await this.store.acquireLease(principal, appId, owner, this.now(), LEASE_MS);
    while (!leased) {
      if (!(await this.store.getGrant(principal, appId))) return false;
      if (this.now() > deadline) throw new ConnectorError("disconnect_busy", "Try again in a moment.", true);
      await sleep(60);
      leased = await this.store.acquireLease(principal, appId, owner, this.now(), LEASE_MS);
    }
    const payload = this.openGrant(principal, app, leased.sealed);
    if (!(await this.store.casDeleteGrant(principal, appId, { owner, version: leased.version }))) return false;
    await this.audit.write({ type: "delete", principal, appId });
    if (payload) await this.revokeAll(principal, app, payload, leased.clientKey);
    return true;
  }

  async listConnected(principal: Principal): Promise<{ appId: string; scopes: readonly string[]; connectedAt: number }[]> {
    assertPrincipal(principal);
    return (await this.store.listGrants(principal)).map((g) => ({ appId: g.appId, scopes: g.scopes, connectedAt: g.createdAt }));
  }

  /** Account deletion: every grant is deleted and revoked, pending sign-ins are purged. Audit rows stay until retention. */
  async deleteAllForPrincipal(principal: Principal): Promise<void> {
    assertPrincipal(principal);
    // Pending sign-ins go first: one that finishes after this can no longer store a grant.
    await this.store.deletePendingFor(principal);
    for (const g of await this.store.listGrants(principal)) {
      if (this.catalog.some((a) => a.id === g.appId)) await this.disconnect(principal, g.appId);
      else {
        const owner = randomUUID();
        if (await this.store.acquireLease(principal, g.appId, owner, this.now(), LEASE_MS)) await this.store.casDeleteGrant(principal, g.appId, { owner });
      }
    }
    await this.audit.write({ type: "account_deleted", principal });
  }

  // ---- maintenance ----
  /** Removes expired pending sign-ins, finished rate-limit windows and audit rows past retention. */
  async purge(): Promise<{ pending: number; audit: number; counters: number }> {
    const now = this.now();
    return { pending: await this.store.purgeExpiredPending(now), counters: await this.store.purgeCounters(now), audit: await this.store.purgeAudit(now - this.retentionDays * 86_400_000) };
  }

  /** Re-seals everything under the current key, so an old key can be retired from the ring. */
  async reseal(): Promise<{ grants: number; clients: number }> {
    let grants = 0;
    let clients = 0;
    let after: string | undefined;
    do {
      const page = await this.store.adminListGrants(after, 100);
      for (const g of page.grants) {
        const app = this.catalog.find((a) => a.id === g.appId);
        if (!app || !this.sealer.isStale(g.sealed)) continue;
        const owner = randomUUID();
        const leased = await this.store.acquireLease(g.principal, g.appId, owner, this.now(), LEASE_MS);
        if (!leased) continue;
        try {
          const sealed = this.sealer.reseal("grant", this.grantFields(g.principal, app), leased.sealed);
          if (await this.store.casUpdateGrant(g.principal, g.appId, { version: leased.version, owner }, { sealed })) grants += 1;
          else await this.store.releaseLease(g.principal, g.appId, owner);
        } catch {
          await this.store.releaseLease(g.principal, g.appId, owner);
        }
      }
      after = page.next;
    } while (after);
    for (const c of await this.store.listClients()) {
      if (!this.sealer.isStale(c.sealed)) continue;
      try {
        if (await this.store.updateClientSealed(c.key, c.sealed, this.sealer.reseal("client", this.clientFields(c.issuer, c.redirectUri), c.sealed))) clients += 1;
      } catch {
        /* leave it: it still opens under its old key while that key is listed */
      }
    }
    return { grants, clients };
  }
}

export function createConnector(config: ConnectorConfig): Connector {
  return new Connector(config);
}
