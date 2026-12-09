import { randomBytes, randomUUID } from "node:crypto";
import type { OAuthClientInformationMixed } from "@modelcontextprotocol/sdk/shared/auth.js";
import { AuditWriter, type AuditEvent } from "./audit/index.js";
import { builtinCatalog, loadCatalog } from "./catalog/index.js";
import type { AnyCatalogInput } from "./catalog/load.js";
import type { ApiApp } from "./catalog/api.js";
import type { CatalogApp, McpApp } from "./catalog/schema.js";
import { createSealer, type KeyRingInput, type Sealer } from "./crypto/index.js";
import { createSafeFetch, postQuantumTlsSupported } from "./net/safe-fetch.js";
import * as api from "./oauth/api.js";
import { drifted, resourceOf } from "./oauth/discovery.js";
import * as flow from "./oauth/flow.js";
import { DiscoveryGuard } from "./oauth/guard.js";
import type { GrantPayload, PendingPayload } from "./oauth/types.js";
import { decide as decidePolicy, type PolicyHooks, type PolicyInput, type PolicyResult } from "./policy/index.js";
import type { ConnectorEvent } from "./events.js";
import type { Kit } from "./kit.js";
import { type AppListing, type ApprovalRequest, type CallArgs, type CallResult, Sdk, type ToolDescriptor } from "./sdk/index.js";
import { type FailureCause, Unavailable } from "./failure.js";
import type { ClientRecord, GrantRecord, PendingRecord, Store, StoreStats } from "./store/types.js";
import { assertPrincipal, AuthorizationRequiredError, ConnectorError, type Principal, samePrincipal } from "./types.js";
import { pollDelay, raceSignal, sleep, withTimeout } from "./util.js";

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
  /** API calls one person may make per minute, across apps. Default 120. */
  readonly apiCallsPerPrincipalPerMinute?: number;
  /** Approval requests one person may cause per hour. Default 60. */
  readonly approvalsPerPrincipalPerHour?: number;
  /** Times one person may save or delete their own OAuth client per hour. Default 20. */
  readonly clientChangesPerPrincipalPerHour?: number;
}

export interface ConnectorConfig {
  /** The host's public origin, e.g. "https://app.example.com". */
  readonly baseUrl: string;
  /** Default "/api/connector/callback". */
  readonly callbackPath?: string;
  /** Default "/api/connector/start". */
  readonly startPath?: string;
  readonly keys: KeyRingInput;
  /** Throw at construction when this runtime cannot offer hybrid post-quantum TLS on outgoing requests. Default false: fall back to classical TLS. */
  readonly requirePostQuantumTls?: boolean;
  readonly store: Store;
  readonly catalog?: readonly CatalogApp[] | readonly AnyCatalogInput[];
  /**
   * OAuth clients the host registered with each provider, by provider name ("google", "microsoft", "slack").
   * The secret stays in memory: it is never stored, logged or put in an event. An API app whose provider has
   * no client here (and no personal one) is listed as needing setup, not offered.
   */
  readonly clients?: Readonly<Record<string, { readonly id: string; readonly secret?: string }>>;
  /**
   * Whether people may bring their own OAuth client for a provider (for example their own Google Cloud
   * project), saved on the connector's own page. true (default): any provider; false: none; a list: only those.
   */
  readonly allowPersonalClients?: boolean | readonly string[];
  /** Default "/api/connector/client". */
  readonly clientPath?: string;
  /** Default "/api/connector/approve". The page for one approval is `<approvePath>/<id>`. */
  readonly approvePath?: string;
  /** Default "/api/connector/connect". `<connectPath>?app=<id>` signs the person in to an app. */
  readonly connectPath?: string;
  readonly hooks?: ConnectorHooks;
  readonly client?: Partial<flow.ClientIdentity>;
  readonly limits?: Limits;
  /** Audit rows older than this many days are removed by `purge()`. Default 365. */
  readonly auditRetentionDays?: number;
  readonly onAuditError?: (errorName: string) => void;
  /**
   * Called for refresh failures (with the class of the cause), revocation outcomes, breaker state
   * changes and store errors. Events never carry a token, a code, a secret or a person's id. It must
   * not throw; if it does, the error is ignored.
   */
  readonly onEvent?: (event: ConnectorEvent) => void;
  /** Discovery cache and per-issuer circuit breaker. The defaults suit most hosts. */
  readonly discovery?: DiscoveryTuning;
  /** Tests only: plain http to loopback. Refused when NODE_ENV is "production". */
  readonly allowInsecureLocalhost?: boolean;
  readonly now?: () => number;
}

export interface DiscoveryTuning {
  /** How long a successful discovery is reused. Default 60000. */
  readonly cacheTtlMs?: number;
  /** Consecutive unreachable answers from one issuer that open its breaker. Default 3. */
  readonly breakerThreshold?: number;
  /** How long an open breaker refuses before it lets one trial call through. Default 30000. */
  readonly breakerCooldownMs?: number;
}

export interface Health {
  /** Store reachable and key ring usable. */
  readonly ok: boolean;
  readonly store: { readonly reachable: boolean; readonly latencyMs?: number };
  readonly keyRing: { readonly ok: boolean; readonly currentKeyId: string; readonly keyIds: readonly string[] };
  /** This runtime can offer hybrid post-quantum TLS (X25519MLKEM768). Whether a given server accepts it is not known here. */
  readonly postQuantumTls: boolean;
  /** Absent when the store could not be reached. */
  readonly revocations?: { readonly queued: number; readonly oldestAgeMs: number | null };
  /** Sealed records still under a key other than the current one. When all four are zero, an old key can be dropped. */
  readonly underOtherKey?: StoreStats["underOtherKey"];
  /** Issuers whose circuit breaker is open or half-open. */
  readonly openBreakers: readonly string[];
  /** API apps whose provider has no host client configured. People may still bring their own where that is allowed. */
  readonly apiAppsWithoutHostClient: readonly string[];
}

export interface MaintainResult {
  readonly revocations: { done: number; retried: number; gaveUp: number };
  readonly purged: { pending: number; audit: number; counters: number; approvals: number };
  /** False when the time budget ran out before everything due was done; the next call carries on. */
  readonly complete: boolean;
}

export interface AccessToken {
  readonly token: string;
  readonly expiresAt?: number;
}

export type CallbackOutcome =
  | { readonly kind: "redirect"; readonly location: string }
  /** The sign-in finished and there was no host page to return to: show a plain "connected" page. */
  | { readonly kind: "connected"; readonly appName: string }
  | { readonly kind: "failed" }
  | { readonly kind: "error" };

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
/** A refresh's new tokens are written back up to this many more times if the store throws. */
const WRITE_RETRIES = 3;
/** After a failed refresh this process won't try the same grant again for 2 s, doubling to 5 min (more if the server said so). */
const BACKOFF_BASE_MS = 2_000;
const BACKOFF_MAX_MS = 5 * 60_000;
const BACKOFF_ENTRIES = 1_000;
/** How long a revocation may take when someone is waiting for it, both tokens together. */
const REVOKE_BUDGET_MS = 3_000;
const MAX_REVOCATION_ATTEMPTS = 10;
/** A claimed revocation row is left alone this long, so concurrent workers don't repeat it. */
const REVOCATION_CLAIM_MS = 120_000;
const REVOCATION_WORKERS = 4;
/** Hooks that never answer are given up on after this long. */
const HOOK_TIMEOUT_MS = 2_000;
/** A sign-in is kept this long after it expires, so a callback that arrived just in time can still finish. */
const PENDING_PURGE_GRACE_MS = 2 * 60_000;
const PURGE_BATCH = 1_000;
/** Codes a provider may send as `error`. Anything else becomes "server_error". Free text is never kept. */
const PROVIDER_ERRORS = new Set(["access_denied", "invalid_request", "unauthorized_client", "unsupported_response_type", "invalid_scope", "server_error", "temporarily_unavailable"]);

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
  readonly clientPath: string;
  readonly approvePath: string;
  readonly connectPath: string;

  private readonly store: Store;
  private readonly sealer: Sealer;
  private readonly hooks: ConnectorHooks;
  private readonly now: () => number;
  private readonly audit: AuditWriter;
  private readonly limits: Required<Limits>;
  private readonly identity: flow.ClientIdentity;
  private readonly discoveryFetch: typeof fetch;
  private readonly strictFetch: typeof fetch;
  /** @internal The fetch API tools go out through: public https only, no redirects, a response-size cap. */
  readonly apiFetch: typeof fetch;
  private readonly hostClients = new Map<string, api.OAuthClient>();
  private readonly personalAllowed: (provider: string) => boolean;
  /** @internal What the SDK and the pages are built from. Not a stable interface. */
  readonly kit: Kit;
  private readonly baseUrl: string;
  private readonly retentionDays: number;
  private readonly serial = new Map<string, Promise<unknown>>();
  private readonly onEvent: ((event: ConnectorEvent) => void) | undefined;
  private readonly guard: DiscoveryGuard;
  /** One token lookup per (person, app) at a time in this process: concurrent callers share its result. */
  private readonly inflight = new Map<string, Promise<AccessToken>>();
  /** Grants whose last refresh failed, and when this process will try again. Bounded. */
  private readonly backoff = new Map<string, { failures: number; until: number }>();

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
    this.clientPath = config.clientPath ?? "/api/connector/client";
    this.approvePath = config.approvePath ?? "/api/connector/approve";
    this.connectPath = config.connectPath ?? "/api/connector/connect";
    for (const p of [this.callbackPath, this.startPath, this.clientPath, this.approvePath, this.connectPath]) if (!p.startsWith("/") || p.includes("?") || p.includes("#")) throw new ConnectorError("config_invalid", "Paths must start with / and have no query.");
    this.redirectUri = `${this.baseUrl}${this.callbackPath}`;
    this.store = config.store;
    this.sealer = createSealer(config.keys);
    this.hooks = config.hooks ?? {};
    this.now = config.now ?? Date.now;
    this.onEvent = config.onEvent;
    this.audit = new AuditWriter(this.store, this.now, (name) => {
      try {
        config.onAuditError?.(name);
      } catch {
        /* the host's callback */
      }
      this.reportStoreError("audit.write", name);
    });
    this.catalog = loadCatalog((config.catalog ?? builtinCatalog) as readonly AnyCatalogInput[], { allowInsecureLocalhost: this.allowInsecureLocalhost });
    for (const [provider, c] of Object.entries(config.clients ?? {})) {
      const ok = (s: unknown, max: number) => typeof s === "string" && s.length >= 1 && s.length <= max && !/[\x00-\x20\x7f]/.test(s);
      if (!/^[a-z][a-z0-9-]{0,23}$/.test(provider) || !c || !ok(c.id, 256) || (c.secret !== undefined && !ok(c.secret, 1024))) throw new ConnectorError("config_invalid", `clients.${provider} needs an id (and a secret, if the provider has one) without spaces.`);
      this.hostClients.set(provider, { id: c.id, ...(c.secret ? { secret: c.secret } : {}) });
    }
    const allow = config.allowPersonalClients ?? true;
    this.personalAllowed = (provider) => (Array.isArray(allow) ? allow.includes(provider) : allow === true);
    this.limits = {
      pendingPerPrincipalPerHour: config.limits?.pendingPerPrincipalPerHour ?? 10,
      openPendingPerPrincipal: config.limits?.openPendingPerPrincipal ?? 5,
      pendingGlobalPerMinute: config.limits?.pendingGlobalPerMinute ?? 300,
      registrationsPerIssuerPerHour: config.limits?.registrationsPerIssuerPerHour ?? 30,
      registrationsPerPrincipalPerHour: config.limits?.registrationsPerPrincipalPerHour ?? 5,
      apiCallsPerPrincipalPerMinute: config.limits?.apiCallsPerPrincipalPerMinute ?? 120,
      approvalsPerPrincipalPerHour: config.limits?.approvalsPerPrincipalPerHour ?? 60,
      clientChangesPerPrincipalPerHour: config.limits?.clientChangesPerPrincipalPerHour ?? 20,
    };
    this.identity = { name: "Sochen", ...config.client };
    this.retentionDays = config.auditRetentionDays ?? 365;
    const opts = { allowInsecureLocalhost: this.allowInsecureLocalhost, requirePostQuantumTls: config.requirePostQuantumTls === true };
    this.discoveryFetch = createSafeFetch({ ...opts, followRedirects: true });
    this.strictFetch = createSafeFetch({ ...opts, followRedirects: false });
    this.guard = new DiscoveryGuard({ ...opts, now: this.now, emit: (e) => this.emit(e), ...config.discovery });
    this.apiFetch = createSafeFetch({ ...opts, followRedirects: false, maxBytes: 6 * 1_048_576, timeoutMs: 20_000 });
    this.kit = {
      store: this.store,
      sealer: this.sealer,
      now: this.now,
      audit: this.audit,
      limits: this.limits,
      hooks: this.hooks,
      emit: (e) => this.emit(e),
      limit: (key, windowMs, max) => this.limit(key, windowMs, max),
      active: (p) => this.active(p),
    };
  }

  private emit(event: ConnectorEvent): void {
    try {
      this.onEvent?.(event);
    } catch {
      /* the host's callback must not break the library */
    }
  }

  /** Reports a failed store call to `onEvent`: the operation and the error's class name, nothing else. @internal */
  reportStoreError(operation: string, error: unknown): void {
    const name = typeof error === "string" ? error : error instanceof Error ? error.name : "Error";
    this.emit({ type: "store_error", operation, error: /^[A-Za-z0-9_.]{1,64}$/.test(name) ? name : "Error" });
  }

  app(id: string): CatalogApp {
    const app = this.catalog.find((a) => a.id === id);
    if (!app) throw new ConnectorError("app_unknown", "That app is not in the catalog.");
    return app;
  }

  /** The catalog entry for a remote MCP server. Throws for an API app. */
  mcpApp(id: string): McpApp {
    const app = this.app(id);
    if (app.kind !== "mcp") throw new ConnectorError("app_unknown", "That app is not an MCP server.");
    return app;
  }

  // ---- the SDK: tools, a directory of apps, calls and approvals (see src/sdk) ----
  private readonly sdk = new Sdk(this);

  /** The tools this person can use right now. With `connect`, also a `connect_<app>` pseudo-tool for each app they could still connect. */
  tools(principal: Principal, opts?: { connect?: boolean }): Promise<ToolDescriptor[]> {
    return this.sdk.tools(principal, opts);
  }

  /** A directory for a "connectors" page: every app offered to this person with its status (connected, available, needs_setup) and the link to act. */
  available(principal: Principal): Promise<AppListing[]> {
    return this.sdk.available(principal);
  }

  /** Runs a tool through the policy. Returns `needs_approval`, `needs_sign_in`, `needs_setup`, `denied`, `error` or `ok`; never approves a message, a payment or an action by itself. */
  call(principal: Principal, args: CallArgs): Promise<CallResult> {
    return this.sdk.call(principal, args);
  }

  /** The person approves one pending request. Call it only from something that knows who they are. The agent never does. */
  approve(principal: Principal, approvalId: string): Promise<boolean> {
    return this.sdk.approve(principal, approvalId);
  }

  /** The person declines one pending request. */
  declineApproval(principal: Principal, approvalId: string): Promise<boolean> {
    return this.sdk.declineApproval(principal, approvalId);
  }

  /** What an approval page shows. Only that person can read it. */
  getApproval(principal: Principal, approvalId: string): ReturnType<Sdk["getApproval"]> {
    return this.sdk.getApproval(principal, approvalId);
  }

  /** The page where a person saves their own OAuth client for a provider. */
  setupUrl(provider: string): string {
    return `${this.baseUrl}${this.clientPath}?provider=${encodeURIComponent(provider)}`;
  }

  /** The link that signs the person in to an app (it starts the sign-in when opened, in their session). */
  connectUrl(appId: string): string {
    return `${this.baseUrl}${this.connectPath}?app=${encodeURIComponent(appId)}`;
  }

  startUrl(pendingId: string): string {
    return `${this.baseUrl}${this.startPath}?p=${encodeURIComponent(pendingId)}`;
  }

  // ---- sealing contexts ----
  /** What a grant is bound to besides the person and the app: the server address and issuer (MCP), or the pinned origin and token endpoint (API). A changed pin makes old grants unreadable. */
  private pin = (app: CatalogApp): [string, string] => (app.kind === "mcp" ? [app.url, app.issuer] : [app.baseUrl, app.auth.type === "oauth2" ? app.auth.tokenEndpoint : "api-key"]);
  private grantFields = (p: Principal, app: CatalogApp) => [p.issuer, p.id, app.id, ...this.pin(app)];
  private pendingFields = (p: Principal, appId: string, pendingId: string) => [p.issuer, p.id, appId, pendingId];
  private clientFields = (issuer: string, redirectUri: string) => [issuer, redirectUri];
  private revocationFields = (p: Principal, appId: string, id: string) => [p.issuer, p.id, appId, id];

  private async active(p: Principal): Promise<boolean> {
    if (!this.hooks.isActive) return true;
    try {
      return (await withTimeout(Promise.resolve(this.hooks.isActive(p)), HOOK_TIMEOUT_MS)) === true;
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
    const recorded = await this.audit.write({ type: "tool_decision", principal: input.principal, appId: input.app.id, tool: input.toolName, risk: result.risk, decision: result.decision });
    // Money and messages are never approved without a record: if the record can't be written, the call is denied.
    if (!recorded && (result.risk === "money" || result.risk === "message")) return { decision: "deny", risk: result.risk };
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
  async beginSignIn(args: { principal: Principal; appId: string; callbackUrl?: string; callbackPathPrefix?: string }): Promise<{ pendingId: string; startUrl: string; expiresAt: number }> {
    const { principal } = args;
    assertPrincipal(principal);
    const app = this.app(args.appId);
    if (!(await this.active(principal))) throw new ConnectorError("account_inactive", "This account can't connect apps right now.");

    // Where the browser goes when it is done: an address on this host, or nowhere (the connector shows its own page).
    let cb: URL | undefined;
    if (args.callbackUrl !== undefined) {
      try {
        cb = new URL(args.callbackUrl);
      } catch {
        throw new ConnectorError("callback_invalid", "Bad callback.");
      }
      if (cb.origin !== this.baseOrigin || cb.username || cb.password || cb.hash || (args.callbackPathPrefix && !cb.pathname.startsWith(args.callbackPathPrefix))) {
        throw new ConnectorError("callback_invalid", "Bad callback.");
      }
    }

    const who = flow.sha256(JSON.stringify([principal.issuer, principal.id]));
    const now = this.now();
    // One person's limits come first: an attempt they are refused for never counts against everyone else's.
    if ((await this.store.countPendingSince(principal, now - PENDING_TTL_MS)) >= this.limits.openPendingPerPrincipal) {
      throw new ConnectorError("rate_limited", "Too many sign-ins are open. Finish or wait.", true);
    }
    await this.limit(`pending:p:${who}`, HOUR, this.limits.pendingPerPrincipalPerHour);
    await this.limit("pending:global", 60_000, this.limits.pendingGlobalPerMinute);

    if (app.kind === "api") return this.beginApiSignIn(principal, app, cb, now);
    const server = await this.guard.discover(app, this.discoveryFetch);
    const scope = app.scopes?.join(" ");
    const { key: clientKey, info } = await this.ensureClient(app, server, principal, who, scope);
    const resource = resourceOf(app);
    const pendingId = b64u(16);
    const state = b64u(32);
    const { url, verifier } = await flow.authorizeUrl(server, info, this.redirectUri, state, resource, scope);
    const target = new URL(url);
    if (target.origin !== new URL(server.authorizationEndpoint).origin) throw new ConnectorError("endpoint_origin", "Bad authorization address.");

    const payload: PendingPayload = { v: 1, verifier, authorizeUrl: url, ...(cb ? { callbackUrl: cb.toString() } : {}), clientKey, server, resource, ...(scope ? { scope } : {}) };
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

  /** Sign-in for an API app: OAuth with the person's or the host's client, or a page where the person pastes a key. */
  private async beginApiSignIn(principal: Principal, app: ApiApp, cb: URL | undefined, now: number): Promise<{ pendingId: string; startUrl: string; expiresAt: number }> {
    const pendingId = b64u(16);
    const state = b64u(32);
    let payload: PendingPayload;
    if (api.isOAuthApp(app)) {
      const resolved = await this.resolveClient(principal, app.auth.provider);
      if (!resolved) throw new ConnectorError("client_not_configured", "This app needs an OAuth client set up first.");
      const { url, verifier } = api.authorizeUrl(app, resolved.client, this.redirectUri, state);
      payload = { v: 1, ...(verifier ? { verifier } : {}), authorizeUrl: url, ...(cb ? { callbackUrl: cb.toString() } : {}), clientKey: resolved.key, server: api.pinnedServer(app), resource: app.baseUrl, scope: app.auth.scopes.join(" ") };
    } else {
      payload = { v: 1, authorizeUrl: "", ...(cb ? { callbackUrl: cb.toString() } : {}), clientKey: `key:${app.id}`, server: api.pinnedServer(app), resource: app.baseUrl };
    }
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

  // ---- OAuth clients for API apps: the person's own, else the host's ----
  private personalFields = (p: Principal, provider: string) => [p.issuer, p.id, provider];

  /** Whether this person may bring their own client for the provider on this host. */
  canBringOwnClient(provider: string): boolean {
    return this.personalAllowed(provider);
  }

  /** Providers API apps in the catalog sign in with. */
  providers(): string[] {
    return [...new Set(this.catalog.flatMap((a) => (a.kind === "api" && a.auth.type === "oauth2" ? [a.auth.provider] : [])))];
  }

  /** The OAuth API apps that sign in through this provider's client. */
  providerApps(provider: string): ApiApp[] {
    return this.catalog.filter((a): a is api.OAuthApiApp => api.isOAuthApp(a) && a.auth.provider === provider);
  }

  hasHostClient(provider: string): boolean {
    return this.hostClients.has(provider);
  }

  private async personalClient(principal: Principal, provider: string): Promise<{ client: api.OAuthClient; fingerprint: string } | undefined> {
    if (!this.personalAllowed(provider)) return undefined;
    const rec = await this.store.getPersonalClient(principal, provider);
    if (!rec) return undefined;
    try {
      const c = JSON.parse(this.sealer.open("personal_client", this.personalFields(principal, provider), rec.sealed)) as { id: string; secret?: string };
      return { client: { id: c.id, ...(c.secret ? { secret: c.secret } : {}) }, fingerprint: rec.fingerprint };
    } catch {
      return undefined;
    }
  }

  /** The client this person signs in to a provider's apps with: their own if saved (and allowed), else the host's, else none. */
  async resolveClient(principal: Principal, provider: string): Promise<{ client: api.OAuthClient; source: "person" | "host"; key: string } | undefined> {
    const own = await this.personalClient(principal, provider);
    if (own) return { client: own.client, source: "person", key: `person:${provider}:${own.fingerprint}` };
    const host = this.hostClients.get(provider);
    return host ? { client: host, source: "host", key: `host:${provider}:${api.clientFingerprint(host.id)}` } : undefined;
  }

  /** The client a grant (or sign-in) was made with, found again by its key. A client that was replaced or removed fails: the person signs in again. */
  private async clientForKey(principal: Principal, provider: string, clientKey: string): Promise<api.OAuthClient> {
    const [source, , fingerprint] = clientKey.split(":");
    if (source === "person") {
      const own = await this.personalClient(principal, provider);
      if (!own || own.fingerprint !== fingerprint) throw new ConnectorError("client_replaced", "The sign-in client was replaced.");
      return own.client;
    }
    const host = this.hostClients.get(provider);
    if (!host) throw new ConnectorError("client_unavailable", "The sign-in client is not configured.", true);
    if (api.clientFingerprint(host.id) !== fingerprint) throw new ConnectorError("client_replaced", "The sign-in client was replaced.");
    return host;
  }

  /**
   * Saves the person's own OAuth client for a provider, sealed. Grants made with their previous own
   * client are disconnected (the revocations are queued first), so they sign in again with the new one.
   * Never echoes the secret.
   */
  async savePersonalClient(principal: Principal, provider: string, input: { id: string; secret: string }): Promise<void> {
    assertPrincipal(principal);
    this.assertProviderOwnClient(provider);
    const id = typeof input?.id === "string" ? input.id.trim() : "";
    const secret = typeof input?.secret === "string" ? input.secret.trim() : "";
    if (!/^[A-Za-z0-9._~:@\/+=-]{8,256}$/.test(id)) throw new ConnectorError("client_invalid", "That doesn't look like a client ID.");
    if (!/^[\x21-\x7e]{6,512}$/.test(secret)) throw new ConnectorError("client_invalid", "That doesn't look like a client secret.");
    if (!(await this.active(principal))) throw new ConnectorError("account_inactive", "This account can't connect apps right now.");
    await this.limit(`client:p:${flow.sha256(JSON.stringify([principal.issuer, principal.id]))}`, HOUR, this.limits.clientChangesPerPrincipalPerHour);
    const fingerprint = api.clientFingerprint(id);
    const now = this.now();
    const prior = await this.store.getPersonalClient(principal, provider);
    await this.store.putPersonalClient({ principal, provider, sealed: this.sealer.seal("personal_client", this.personalFields(principal, provider), JSON.stringify({ id, secret })), fingerprint, createdAt: prior?.createdAt ?? now, updatedAt: now });
    await this.audit.write({ type: "client_saved", principal, code: provider });
    await this.disconnectClientGrants(principal, provider, fingerprint);
  }

  /** Removes the person's own client for a provider and disconnects the grants made with it. False when there was none and nothing to disconnect. */
  async deletePersonalClient(principal: Principal, provider: string): Promise<boolean> {
    assertPrincipal(principal);
    if (!this.providers().includes(provider)) throw new ConnectorError("provider_unknown", "Unknown provider.");
    await this.limit(`client:p:${flow.sha256(JSON.stringify([principal.issuer, principal.id]))}`, HOUR, this.limits.clientChangesPerPrincipalPerHour);
    const removed = await this.store.deletePersonalClient(principal, provider);
    if (removed) await this.audit.write({ type: "client_deleted", principal, code: provider });
    const disconnected = await this.disconnectClientGrants(principal, provider, undefined);
    return removed || disconnected > 0;
  }

  /** Whether the person has their own client for the provider, and its (non-secret) id. */
  async personalClientInfo(principal: Principal, provider: string): Promise<{ id: string } | undefined> {
    assertPrincipal(principal);
    const own = await this.personalClient(principal, provider);
    return own ? { id: own.client.id } : undefined;
  }

  private assertProviderOwnClient(provider: string): void {
    if (!this.providers().includes(provider)) throw new ConnectorError("provider_unknown", "Unknown provider.");
    if (!this.personalAllowed(provider)) throw new ConnectorError("personal_clients_off", "This host does not let people bring their own client for that provider.");
  }

  /** Disconnects the person's grants for the provider's apps that were made with one of their own clients other than `keep` (a fingerprint). */
  private async disconnectClientGrants(principal: Principal, provider: string, keep: string | undefined): Promise<number> {
    let n = 0;
    let failed = false;
    for (const g of await this.store.listGrants(principal)) {
      const app = this.catalog.find((a) => a.id === g.appId);
      if (!app || !api.isOAuthApp(app) || app.auth.provider !== provider) continue;
      const [source, , fp] = g.clientKey.split(":");
      if (source !== "person" || fp === keep) continue;
      try {
        if (await this.disconnect(principal, g.appId)) n += 1;
      } catch (e) {
        failed = true;
        this.reportStoreError("client.disconnect", e);
      }
    }
    if (failed) throw new ConnectorError("disconnect_incomplete", "Some apps could not be disconnected. Try again.", true);
    return n;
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
  private async markClientDead(key: string, issuer: string, usedSealed: string): Promise<boolean> {
    const dead = this.sealer.seal("client", this.clientFields(issuer, this.redirectUri), JSON.stringify({ dead: true, at: this.now() }));
    return this.store.updateClientSealed(key, usedSealed, dead);
  }

  /**
   * Forgets this host's registration at the app's authorization server, so the next sign-in registers
   * again. For when the server fails at its own sign-in page (which the library can't see) after
   * discarding registrations. Grants already made are kept. False when there was no registration.
   */
  async resetClient(appId: string): Promise<boolean> {
    const app = this.app(appId);
    if (app.kind !== "mcp") return false;
    const key = flow.clientKeyOf(app.issuer, this.redirectUri);
    const rec = await this.store.getClient(key);
    return rec ? this.markClientDead(key, app.issuer, rec.sealed) : false;
  }

  /** What the start page may show about a pending sign-in. Never any secret. */
  async inspectPending(pendingId: string): Promise<{ app: CatalogApp; principal: Principal; status: PendingRecord["status"] } | undefined> {
    const p = await this.store.getPending(pendingId);
    if (!p || this.now() >= p.expiresAt) return undefined;
    const app = this.catalog.find((a) => a.id === p.appId);
    return app ? { app, principal: p.principal, status: p.status } : undefined;
  }

  /**
   * Single use: moves the sign-in to "started", binds it to this browser's nonce, and returns the
   * authorization server's URL to send the browser to. The caller has already checked the person.
   * With `confirmedWithoutSession` (the confirm page's Continue button) the sign-in also records
   * that, which lets the callback accept a browser with no session. The first call wins: the move
   * from "created" is atomic, so a second one finds the sign-in already bound and fails.
   */
  async startInBrowser(pendingId: string, nonce: string, opts: { confirmedWithoutSession?: boolean } = {}): Promise<string> {
    const p = await this.store.getPending(pendingId);
    if (!p || this.now() >= p.expiresAt || p.status !== "created") throw new ConnectorError("pending_invalid", "This sign-in link can't be used.");
    if (!(await this.active(p.principal))) throw new ConnectorError("account_inactive", "This account can't connect apps right now.");
    const owner = this.catalog.find((a) => a.id === p.appId);
    if (!owner || (owner.kind === "api" && owner.auth.type !== "oauth2")) throw new ConnectorError("pending_invalid", "This sign-in link can't be used.");
    const payload = this.openPending(p);
    const sealed = opts.confirmedWithoutSession ? this.sealer.seal("pending", this.pendingFields(p.principal, p.appId, p.id), JSON.stringify({ ...payload, confirmedWithoutSession: true })) : undefined;
    if (!(await this.store.transitionPending(pendingId, ["created"], { status: "started", nonceHash: flow.sha256(nonce), ...(sealed ? { sealed } : {}) }))) throw new ConnectorError("pending_invalid", "This sign-in link can't be used.");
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
    const app = this.catalog.find((a) => a.id === p.appId);
    const done = async (outcome: string | null): Promise<CallbackOutcome> => {
      if (outcome) {
        try {
          await this.store.transitionPending(p.id, ["completing"], { status: "failed", outcome });
        } catch (e) {
          this.reportStoreError("pending.transition", e); // the browser still goes back to eve, which reports a retryable failure
        }
        await this.audit.write({ type: "signin_failed", principal: p.principal, appId: p.appId, code: outcome });
      }
      // No host page to return to (a sign-in begun without a callback): the connector says so itself.
      if (!payload.callbackUrl) return outcome ? { kind: "failed" } : { kind: "connected", appName: app?.name ?? "the app" };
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

    if (!app) return done("app_unknown");
    let tokens: flow.Tokens;
    let clientId: string;
    let usedClient: string | undefined;
    try {
      if (app.kind === "api") {
        if (!api.isOAuthApp(app)) return done("invalid_response");
        const client = await this.clientForKey(p.principal, app.auth.provider, payload.clientKey);
        clientId = client.id;
        tokens = await api.exchange(app, client, code, payload.verifier, this.redirectUri, this.now(), withDeadline(this.strictFetch, 10_000));
      } else {
        const loaded = await this.loadClient(payload.clientKey, payload.server.issuer);
        clientId = loaded.info.client_id;
        usedClient = loaded.sealed;
        tokens = await flow.exchange(payload.server, loaded.info, code, payload.verifier!, this.redirectUri, payload.resource, app.scopes, this.now(), withDeadline(this.strictFetch, 10_000));
      }
    } catch (e) {
      // The server did issue tokens, but we refuse them: they are revoked, not just dropped.
      if (e instanceof flow.TokensRefused) await this.revokeIssued(p.principal, app, payload, e.tokens);
      // The server forgot our registration: mark it dead so the next sign-in (anyone's) registers again.
      if (e instanceof ConnectorError && e.code === "invalid_client" && usedClient) {
        await this.markClientDead(payload.clientKey, payload.server.issuer, usedClient).catch((x) => this.reportStoreError("client.update", x));
      }
      return done(e instanceof ConnectorError && /^[a-z_]+$/.test(e.code) ? e.code : "exchange_failed");
    }

    const grant: GrantPayload = { v: 1, accessToken: tokens.accessToken, ...(tokens.refreshToken ? { refreshToken: tokens.refreshToken } : {}), ...(tokens.scope ? { scope: tokens.scope } : {}), server: payload.server, resource: payload.resource, clientId };
    const stored = await this.persistGrant(p, app, grant, { expiresAt: tokens.expiresAt, scopes: (tokens.scope ?? payload.scope ?? "").split(/\s+/).filter(Boolean), clientKey: payload.clientKey }, tokens);
    return done(stored ? null : "store_failed");
  }

  /**
   * Stores the grant a finished sign-in made. The sign-in is marked done first: if it was purged meanwhile
   * (the account was deleted) that fails and nothing is stored. Only then is the grant written, replacing an
   * older one by compare-and-set. Tokens that were issued but not kept are revoked. Audits and tells the host.
   * The sign-in must be in "completing".
   */
  private async persistGrant(p: PendingRecord, app: CatalogApp, grant: GrantPayload, meta: { expiresAt: number | null; scopes: string[]; clientKey: string }, issued?: flow.Tokens): Promise<boolean> {
    const now = this.now();
    const record = {
      principal: p.principal,
      appId: app.id,
      sealed: this.sealer.seal("grant", this.grantFields(p.principal, app), JSON.stringify(grant)),
      expiresAt: meta.expiresAt,
      scopes: meta.scopes,
      clientKey: meta.clientKey,
      writtenBy: p.id,
      createdAt: now,
      updatedAt: now,
    };
    let stored = false;
    try {
      if (await this.store.transitionPending(p.id, ["completing"], { status: "succeeded" })) {
        try {
          stored = await this.storeGrant(p.principal, app, record);
        } catch (e) {
          this.reportStoreError("grant.store", e);
          // The write may have landed with only its answer lost: if the stored grant is this sign-in's, it stands.
          stored = (await this.store.getGrant(p.principal, app.id).catch(() => undefined))?.writtenBy === p.id;
        }
        if (!stored) await this.store.transitionPending(p.id, ["succeeded"], { status: "failed", outcome: "store_failed" });
      }
    } catch (e) {
      this.reportStoreError("pending.transition", e);
    }
    // Tokens we won't keep are revoked.
    if (!stored) {
      if (issued) await this.revokeIssued(p.principal, app, { server: grant.server, resource: grant.resource, clientKey: meta.clientKey }, issued);
      return false;
    }
    await this.audit.write({ type: "signin_completed", principal: p.principal, appId: app.id });
    if (this.hooks.onConnected) {
      try {
        await withTimeout(Promise.resolve(this.hooks.onConnected(p.principal, app)), HOOK_TIMEOUT_MS);
      } catch {
        /* the host's notification must not undo the sign-in */
      }
    }
    return true;
  }

  /**
   * The person pasted an API key on the connector's own page. The key is sealed like a token and never
   * leaves this library's pages: it does not pass through chat. Single use: the sign-in link works once.
   * The caller has checked that the person in the browser is `principal`.
   */
  async submitApiKey(principal: Principal, pendingId: string, key: string): Promise<{ callbackUrl?: string; appName: string }> {
    assertPrincipal(principal);
    const p = typeof pendingId === "string" ? await this.store.getPendingFor(principal, pendingId) : undefined;
    const app = p ? this.catalog.find((a) => a.id === p.appId) : undefined;
    if (!p || !app || app.kind !== "api" || app.auth.type !== "apiKey" || p.status !== "created" || this.now() >= p.expiresAt) throw new ConnectorError("pending_invalid", "This sign-in link can't be used.");
    if (!(await this.active(principal))) throw new ConnectorError("account_inactive", "This account can't connect apps right now.");
    // Header-safe printable characters only: a key with a newline in it could inject headers.
    if (typeof key !== "string" || !/^[\x21-\x7e]{8,2048}$/.test(key.trim())) throw new ConnectorError("key_invalid", "That doesn't look like an API key.");
    const payload = this.openPending(p);
    if (!(await this.store.transitionPending(p.id, ["created"], { status: "completing" }))) throw new ConnectorError("pending_invalid", "This sign-in link can't be used.");
    const grant: GrantPayload = { v: 1, accessToken: key.trim(), server: payload.server, resource: payload.resource };
    if (!(await this.persistGrant(p, app, grant, { expiresAt: null, scopes: [], clientKey: payload.clientKey }))) {
      await this.audit.write({ type: "signin_failed", principal, appId: app.id, code: "store_failed" });
      throw new ConnectorError("store_failed", "The key could not be saved. Try again.", true);
    }
    return { ...(payload.callbackUrl ? { callbackUrl: (() => { const to = new URL(payload.callbackUrl); to.searchParams.set("connector", p.id); return to.toString(); })() } : {}), appName: app.name };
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
      for (let polls = 0; !leased; polls += 1) {
        if (!(await this.store.getGrant(principal, app.id))) break;
        if (this.now() > deadline) return false;
        await sleep(pollDelay(polls));
        leased = await this.store.acquireLease(principal, app.id, owner, this.now(), LEASE_MS);
      }
      if (!leased) continue;
      const old = this.openGrant(principal, app, leased.sealed);
      // The old tokens are queued for revocation before the grant that holds them is replaced.
      let queued: Queued | undefined;
      try {
        queued = old ? await this.queueRevocation(principal, app, old, leased.clientKey, 60_000) : undefined;
      } catch (e) {
        await this.store.releaseLease(principal, app.id, owner).catch(() => undefined);
        throw e;
      }
      if (await this.store.casReplaceGrant(principal, app.id, { version: leased.version, owner }, record)) {
        await this.audit.write({ type: "grant_replaced", principal, appId: app.id });
        if (queued) await this.revokeQueued(principal, app, queued);
        return true;
      }
      if (queued) await this.store.deleteRevocation(queued.id).catch((e) => this.reportStoreError("revocation.delete", e)); // the old grant is still live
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
      const queued = await this.queueRevocation(principal, app, payload, clientKey ?? base.clientKey!, 60_000);
      if (queued) await this.revokeQueued(principal, app, queued);
    } catch (e) {
      // The queue is unreachable: one direct attempt is still better than leaving live tokens behind.
      this.reportStoreError("revocation.enqueue", e);
      const item = this.revokeItem(payload, clientKey ?? base.clientKey!, app);
      if (item) await this.tryRevoke(item, REVOKE_BUDGET_MS);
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

  /** Not yet due for renewal. Renews early by a fifth of the token's lifetime, at most 60 s, so short-lived tokens still get used. */
  private fresh(g: Pick<GrantRecord, "expiresAt" | "updatedAt">): boolean {
    if (g.expiresAt === null) return true;
    const early = Math.max(0, Math.min(RENEW_EARLY_MS, Math.floor((g.expiresAt - g.updatedAt) / 5)));
    return g.expiresAt - early > this.now();
  }

  /**
   * A current access token, renewed when it is about to lapse. Throws AuthorizationRequiredError
   * when there is no usable sign-in. Refresh runs under a short lease (no transaction is held
   * across the network), and every write is compare-and-set. Callers in this process who ask for
   * the same person's token at the same moment share one lookup. After a failed refresh this process
   * waits (2 s, doubling to 5 min, or as long as the server asked) before trying that grant again.
   */
  async getAccessToken(principal: Principal, appId: string): Promise<AccessToken> {
    assertPrincipal(principal);
    const app = this.app(appId);
    if (!(await this.active(principal))) throw new ConnectorError("account_inactive", "This account can't use connected apps right now.");
    const key = JSON.stringify([principal.issuer, principal.id, appId]);
    const running = this.inflight.get(key);
    if (running) return running;
    const run: Promise<AccessToken> = this.tokenFor(principal, app, key).finally(() => {
      if (this.inflight.get(key) === run) this.inflight.delete(key);
    });
    this.inflight.set(key, run);
    return run;
  }

  private async tokenFor(principal: Principal, app: CatalogApp, key: string): Promise<AccessToken> {
    const appId = app.id;
    const deadline = this.now() + LEASE_MS + 3_000;
    const owner = randomUUID();
    for (let polls = 0; ; ) {
      const grant = await this.store.getGrant(principal, appId);
      if (!grant) throw new AuthorizationRequiredError(appId);
      const payload = this.openGrant(principal, app, grant.sealed);
      // Unreadable (changed catalog URL or issuer, wrong key, tampering): the person signs in again.
      if (!payload) throw new AuthorizationRequiredError(appId);
      if (this.fresh(grant)) return { token: payload.accessToken, ...(grant.expiresAt !== null ? { expiresAt: grant.expiresAt } : {}) };

      const hold = this.backoff.get(key);
      if (hold && hold.until > this.now()) throw new ConnectorError("refresh_unavailable", "Could not renew the sign-in just now.", true);

      const leased = await this.store.acquireLease(principal, appId, owner, this.now(), LEASE_MS);
      if (!leased) {
        if (this.now() > deadline) throw new ConnectorError("refresh_busy", "Renewing the sign-in is taking too long.", true);
        await sleep(pollDelay(polls++));
        continue;
      }
      try {
        const current = this.openGrant(principal, app, leased.sealed);
        if (!current) {
          await this.store.casDeleteGrant(principal, appId, { owner, version: leased.version });
          throw new AuthorizationRequiredError(appId);
        }
        if (this.fresh(leased)) {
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
          if (app.kind === "api") {
            // API apps pin their endpoints in the catalog: there is nothing to discover, only drift to rule out.
            if (!api.isOAuthApp(app)) throw new ConnectorError("server_drift", "The app's sign-in changed.");
            const pinned = api.pinnedServer(app);
            if (drifted(current.server, pinned)) throw new ConnectorError("server_drift", "The app's sign-in server changed.");
            server = pinned;
            const client = await raceSignal(this.clientForKey(principal, app.auth.provider, leased.clientKey), deadlineSignal);
            // The client was replaced since this grant was made: its refresh token belongs to the old one.
            if (current.clientId && client.id !== current.clientId) throw new ConnectorError("client_replaced", "The sign-in client was replaced.");
            tokens = await api.refresh(app, client, current.refreshToken, this.now(), withSignal(this.strictFetch, deadlineSignal));
          } else {
            const found = await this.guard.discover(app, withSignal(this.discoveryFetch, deadlineSignal));
            if (drifted(current.server, found)) throw new ConnectorError("server_drift", "The app's sign-in server changed.");
            server = found;
            const client = await raceSignal(this.loadClient(leased.clientKey, current.server.issuer), deadlineSignal);
            usedClient = client.sealed;
            // The shared registration was replaced since this grant was made: its refresh token belongs to the old one.
            if (current.clientId && client.info.client_id !== current.clientId) throw new ConnectorError("client_replaced", "The app's registration was replaced.");
            tokens = await flow.refresh(server, client.info, current.refreshToken, current.resource, app.scopes, this.now(), withSignal(this.strictFetch, deadlineSignal));
          }
        } catch (e) {
          if (e instanceof flow.TokensRefused) await this.revokeIssued(principal, app, { server, resource: current.resource }, e.tokens, leased.clientKey, current.refreshToken);
          const code = e instanceof ConnectorError ? e.code : "refresh_unavailable";
          await this.audit.write({ type: "refresh_failed", principal, appId, code });
          // Only a real refusal ends a grant: the refresh token is dead, the server changed under it, or its client is gone for good.
          if (code === "invalid_grant" || code === "server_drift" || code === "client_missing") {
            this.emit({ type: "refresh_failed", appId, code, cause: { kind: code === "invalid_grant" ? "invalid_grant" : "other" } });
            await this.dropGrant(principal, app, { owner, version: leased.version }, code);
            throw new AuthorizationRequiredError(appId);
          }
          // The server no longer knows the shared registration (or it was replaced or is unreadable). The grant stays
          // until a new sign-in replaces it, and everyone's next sign-in registers afresh. Only the people whose
          // refresh tokens belonged to that registration are asked to sign in again.
          if (code === "invalid_client" || code === "client_dead" || code === "client_replaced") {
            this.emit({ type: "refresh_failed", appId, code, cause: { kind: "invalid_client" } });
            if (code === "invalid_client" && usedClient) await this.markClientDead(leased.clientKey, current.server.issuer, usedClient).catch(() => undefined);
            await this.store.releaseLease(principal, appId, owner);
            throw new AuthorizationRequiredError(appId);
          }
          // Anything else (a network error, metadata that doesn't match, a refused scope) may pass: keep the grant and try later.
          const failure: FailureCause = e instanceof Unavailable ? e.failure : { kind: e instanceof ConnectorError && e.code === "timeout" ? "timeout" : "other" };
          const backoffMs = this.holdOff(key, e instanceof Unavailable ? e.retryAfterMs : undefined);
          this.emit({ type: "refresh_failed", appId, code, cause: failure, backoffMs });
          await this.store.releaseLease(principal, appId, owner);
          throw new ConnectorError("refresh_unavailable", "Could not renew the sign-in just now.", true);
        }
        this.backoff.delete(key);
        const next: GrantPayload = { ...current, accessToken: tokens.accessToken, ...(tokens.refreshToken ? { refreshToken: tokens.refreshToken } : {}), ...(tokens.scope ? { scope: tokens.scope } : {}), server };
        const patch = {
          sealed: this.sealer.seal("grant", this.grantFields(principal, app), JSON.stringify(next)),
          expiresAt: tokens.expiresAt,
          updatedAt: this.now(),
          ...(tokens.scope ? { scopes: tokens.scope.split(/\s+/).filter(Boolean) } : {}),
        };
        let ok: boolean;
        try {
          ok = await this.saveRefreshed(principal, appId, { version: leased.version, owner }, patch);
        } catch {
          // The store stayed down for the whole retry window. What the server issued is valid, so the caller gets it;
          // the stored refresh token may now be one the server has retired, which the next refresh will find out.
          await this.audit.write({ type: "refresh_failed", principal, appId, code: "store_failed" });
          return { token: tokens.accessToken, ...(tokens.expiresAt !== null ? { expiresAt: tokens.expiresAt } : {}) };
        }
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

  /**
   * Writes a refresh's result under the lease. A store error is retried a few times (about 3 s in all,
   * well inside the lease), because the server has already retired the old refresh token: losing this
   * write loses the grant. If an earlier try threw and a later one finds the version moved, the write
   * may have landed with only its answer lost, so the stored grant is compared before calling it lost.
   */
  private async saveRefreshed(principal: Principal, appId: string, lease: { version: number; owner: string }, patch: Parameters<Store["casUpdateGrant"]>[3]): Promise<boolean> {
    let threw = false;
    for (let i = 0; ; i += 1) {
      try {
        if (await this.store.casUpdateGrant(principal, appId, lease, patch)) return true;
        return threw ? (await this.store.getGrant(principal, appId))?.sealed === patch.sealed : false;
      } catch (e) {
        threw = true;
        this.reportStoreError("grant.update", e);
        if (i >= WRITE_RETRIES) throw e;
        await sleep(250 * 3 ** i);
      }
    }
  }

  /** Records a failed refresh for this grant and returns how long this process will now refuse to try again. */
  private holdOff(key: string, retryAfterMs: number | undefined): number {
    const failures = (this.backoff.get(key)?.failures ?? 0) + 1;
    const base = Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** (failures - 1));
    const ms = Math.max(retryAfterMs ?? 0, Math.round(base * (0.8 + Math.random() * 0.4)));
    this.backoff.delete(key);
    this.backoff.set(key, { failures, until: this.now() + ms });
    if (this.backoff.size > BACKOFF_ENTRIES) {
      for (const [k, v] of this.backoff) if (v.until <= this.now()) this.backoff.delete(k);
      while (this.backoff.size > BACKOFF_ENTRIES) this.backoff.delete(this.backoff.keys().next().value!);
    }
    return ms;
  }

  /**
   * Deletes the grant under a held lease (compare-and-set) and audits. Revocation of what it held is
   * queued first, so a crash between the two can't leave live tokens that nothing will revoke; the
   * queue is worked by `maintain()`, so this path never waits on the app's server.
   */
  private async dropGrant(principal: Principal, app: CatalogApp, lease: { owner: string; version: number }, code: string): Promise<boolean> {
    const rec = await this.store.getGrant(principal, app.id);
    const payload = rec ? this.openGrant(principal, app, rec.sealed) : undefined;
    const queued = payload ? await this.queueRevocation(principal, app, payload, rec!.clientKey, 5_000) : undefined;
    const deleted = await this.store.casDeleteGrant(principal, app.id, lease).catch(async (e) => {
      if (queued) await this.store.deleteRevocation(queued.id).catch(() => undefined);
      throw e;
    });
    if (!deleted) {
      if (queued) await this.store.deleteRevocation(queued.id).catch((e) => this.reportStoreError("revocation.delete", e));
      return false;
    }
    await this.audit.write({ type: "grant_expired", principal, appId: app.id, code });
    if (queued) await this.audit.write({ type: "revoke_failed", principal, appId: app.id, code: "queued" });
    return true;
  }

  /** The server rejected the access token (eve calls this from `evict`): the next use must refresh. */
  async invalidate(principal: Principal, appId: string): Promise<void> {
    assertPrincipal(principal);
    this.app(appId);
    this.inflight.delete(JSON.stringify([principal.issuer, principal.id, appId]));
    await this.store.expireGrant(principal, appId);
  }

  // ---- revoke and delete ----
  private revokeItem(payload: GrantPayload, clientKey: string, app: CatalogApp): RevokeItem | undefined {
    const endpoint = payload.server.revocationEndpoint;
    if (!endpoint) return undefined;
    // API apps revoke with the token alone: no client is looked up, so a removed client can't leave tokens live.
    const apiStyle = api.isOAuthApp(app) ? { style: app.auth.style ?? "standard" } : undefined;
    return { endpoint, issuer: payload.server.issuer, clientKey, refreshToken: payload.refreshToken, accessToken: payload.accessToken, ...(apiStyle ? { api: apiStyle } : {}) };
  }

  /** Writes the revocation to the queue (sealed) and returns its id. Undefined when the server has no revocation endpoint. Throws when the queue can't be written. */
  private async queueRevocation(principal: Principal, app: CatalogApp, payload: GrantPayload, clientKey: string, delayMs: number): Promise<Queued | undefined> {
    const item = this.revokeItem(payload, clientKey, app);
    if (!item) return undefined;
    const id = randomUUID();
    const now = this.now();
    await this.store.enqueueRevocation({ id, principal, appId: app.id, sealed: this.sealer.seal("revocation", this.revocationFields(principal, app.id, id), JSON.stringify(item)), attempts: 1, nextAt: now + delayMs, createdAt: now });
    return { id, item };
  }

  /** One short attempt for a queued revocation: sent, the row goes; not sent, it stays for `maintain()`. */
  private async revokeQueued(principal: Principal, app: CatalogApp, queued: Queued): Promise<void> {
    if (await this.tryRevoke(queued.item, REVOKE_BUDGET_MS)) {
      await this.store.deleteRevocation(queued.id).catch((e) => this.reportStoreError("revocation.delete", e)); // a row left behind only means a repeat
      await this.audit.write({ type: "revoke", principal, appId: app.id });
      this.emit({ type: "revocation", appId: app.id, outcome: "revoked" });
    } else {
      await this.audit.write({ type: "revoke_failed", principal, appId: app.id, code: "queued" });
      this.emit({ type: "revocation", appId: app.id, outcome: "queued" });
    }
  }

  /**
   * Revokes both tokens within one short budget, at the same time. Done when the refresh token is revoked
   * and the access token either is, or the server says it doesn't revoke that kind (then there is nothing to retry).
   */
  private async tryRevoke(item: RevokeItem, budgetMs: number): Promise<boolean> {
    try {
      const f = withDeadline(this.strictFetch, budgetMs);
      if (item.api) {
        // Slack's auth.revoke takes the token it revokes as the credential, and a refresh token can't be one.
        const [refresh, access] = await Promise.all([
          item.refreshToken && item.api.style !== "slack" ? api.revoke(item.api, item.endpoint, item.refreshToken, "refresh_token", f) : Promise.resolve("ok" as const),
          api.revoke(item.api, item.endpoint, item.accessToken, "access_token", f),
        ]);
        return refresh === "ok" && access !== "failed";
      }
      const client = (await this.loadClient(item.clientKey, item.issuer)).info;
      const [refresh, access] = await Promise.all([
        item.refreshToken ? flow.revoke(item.endpoint, client, item.refreshToken, "refresh_token", f) : Promise.resolve("ok" as const),
        flow.revoke(item.endpoint, client, item.accessToken, "access_token", f),
      ]);
      return refresh === "ok" && access !== "failed";
    } catch {
      return false;
    }
  }

  /**
   * Works queued revocations: claims up to `limit` due rows (no other worker gets them meanwhile) and
   * retries them, a few at a time. Gives up on a row after 10 tries spread over about a day.
   * `maintain()` calls this for you.
   */
  async processRevocations(limit = 50): Promise<{ done: number; retried: number; gaveUp: number }> {
    const { claimed: _claimed, ...out } = await this.revocationPass(limit, Infinity);
    return out;
  }

  private async revocationPass(limit: number, deadline: number): Promise<{ done: number; retried: number; gaveUp: number; claimed: number }> {
    const out = { done: 0, retried: 0, gaveUp: 0 };
    const rows = await this.store.claimRevocations(this.now(), limit, REVOCATION_CLAIM_MS);
    const queue = [...rows];
    const worker = async () => {
      for (let r = queue.shift(); r; r = queue.shift()) {
        try {
          // Out of time: hand the row back unchanged so the next run takes it at once.
          if (performance.now() >= deadline) await this.store.rescheduleRevocation(r.id, r.attempts, r.nextAt);
          else await this.revokeOne(r, out);
        } catch (e) {
          this.reportStoreError("revocation.process", e); // its claim runs out and it is tried again
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(REVOCATION_WORKERS, rows.length) }, worker));
    return { ...out, claimed: rows.length };
  }

  private async revokeOne(r: Awaited<ReturnType<Store["claimRevocations"]>>[number], out: { done: number; retried: number; gaveUp: number }): Promise<void> {
    let item: RevokeItem;
    try {
      item = JSON.parse(this.sealer.open("revocation", this.revocationFields(r.principal, r.appId, r.id), r.sealed));
    } catch {
      await this.store.deleteRevocation(r.id);
      out.gaveUp += 1;
      return;
    }
    if (await this.tryRevoke(item, REVOKE_BUDGET_MS)) {
      await this.store.deleteRevocation(r.id);
      await this.audit.write({ type: "revoke", principal: r.principal, appId: r.appId });
      this.emit({ type: "revocation", appId: r.appId, outcome: "revoked" });
      out.done += 1;
    } else if (r.attempts >= MAX_REVOCATION_ATTEMPTS) {
      await this.store.deleteRevocation(r.id);
      await this.audit.write({ type: "revoke_failed", principal: r.principal, appId: r.appId, code: "gave_up" });
      this.emit({ type: "revocation", appId: r.appId, outcome: "gave_up" });
      out.gaveUp += 1;
    } else {
      await this.store.rescheduleRevocation(r.id, r.attempts + 1, this.now() + Math.min(12 * HOUR, 60_000 * 2 ** r.attempts));
      this.emit({ type: "revocation", appId: r.appId, outcome: "retry_scheduled" });
      out.retried += 1;
    }
  }

  /** Deletes the grant locally first, then revokes at the server (queued before the delete, retried from the queue). */
  async disconnect(principal: Principal, appId: string): Promise<boolean> {
    assertPrincipal(principal);
    const app = this.app(appId);
    const owner = randomUUID();
    const deadline = this.now() + LEASE_MS + 3_000;
    let leased = await this.store.acquireLease(principal, appId, owner, this.now(), LEASE_MS);
    for (let polls = 0; !leased; polls += 1) {
      if (!(await this.store.getGrant(principal, appId))) return false;
      if (this.now() > deadline) throw new ConnectorError("disconnect_busy", "Try again in a moment.", true);
      await sleep(pollDelay(polls));
      leased = await this.store.acquireLease(principal, appId, owner, this.now(), LEASE_MS);
    }
    const payload = this.openGrant(principal, app, leased.sealed);
    // The revocation is written before the grant is deleted: if it can't be, the grant stays and the caller may try again.
    let queued: Queued | undefined;
    try {
      queued = payload ? await this.queueRevocation(principal, app, payload, leased.clientKey, 60_000) : undefined;
    } catch (e) {
      await this.store.releaseLease(principal, appId, owner).catch(() => undefined);
      throw e;
    }
    let deleted: boolean;
    try {
      deleted = await this.store.casDeleteGrant(principal, appId, { owner, version: leased.version });
    } catch (e) {
      if (queued) await this.store.deleteRevocation(queued.id).catch(() => undefined);
      await this.store.releaseLease(principal, appId, owner).catch(() => undefined);
      throw e;
    }
    if (!deleted) {
      if (queued) await this.store.deleteRevocation(queued.id).catch((e) => this.reportStoreError("revocation.delete", e));
      return false;
    }
    await this.audit.write({ type: "delete", principal, appId });
    if (queued) await this.revokeQueued(principal, app, queued);
    return true;
  }

  async listConnected(principal: Principal): Promise<{ appId: string; scopes: readonly string[]; connectedAt: number }[]> {
    assertPrincipal(principal);
    return (await this.store.listGrants(principal)).map((g) => ({ appId: g.appId, scopes: g.scopes, connectedAt: g.createdAt }));
  }

  /**
   * Account deletion: every grant is deleted and revoked, pending sign-ins are purged. Audit rows stay
   * until retention. An app that can't be disconnected doesn't stop the others; one error is thrown at
   * the end, and running it again finishes the job.
   */
  async deleteAllForPrincipal(principal: Principal): Promise<void> {
    assertPrincipal(principal);
    // Pending sign-ins go first: one that finishes after this can no longer store a grant.
    await this.store.deletePendingFor(principal);
    await this.store.deleteApprovalsFor(principal);
    let failed = 0;
    for (const g of await this.store.listGrants(principal)) {
      try {
        if (this.catalog.some((a) => a.id === g.appId)) await this.disconnect(principal, g.appId);
        else {
          const owner = randomUUID();
          if (await this.store.acquireLease(principal, g.appId, owner, this.now(), LEASE_MS)) await this.store.casDeleteGrant(principal, g.appId, { owner });
        }
      } catch (e) {
        failed += 1;
        this.reportStoreError("account.delete", e);
      }
    }
    if (failed > 0) throw new ConnectorError("delete_incomplete", "Some apps could not be disconnected. Try again.", true);
    // The person's own OAuth clients go last, once nothing is left that was made with them.
    await this.store.deletePersonalClientsFor(principal);
    await this.audit.write({ type: "account_deleted", principal });
  }

  // ---- maintenance ----
  /** Removes expired pending sign-ins, finished rate-limit windows and audit rows past retention. */
  async purge(): Promise<{ pending: number; audit: number; counters: number; approvals: number }> {
    const { finished: _finished, ...out } = await this.purgeWithin(Infinity);
    return out;
  }

  /** Deletes in batches so no single statement is huge, until nothing is left or the deadline (a `performance.now()` value) passes. */
  private async purgeWithin(deadline: number): Promise<{ pending: number; audit: number; counters: number; approvals: number; finished: boolean }> {
    const out = { pending: 0, audit: 0, counters: 0, approvals: 0, finished: true };
    const now = this.now();
    const steps = [
      ["pending", (n: number) => this.store.purgeExpiredPending(now - PENDING_PURGE_GRACE_MS, n)],
      ["approvals", (n: number) => this.store.purgeApprovals(now - PENDING_PURGE_GRACE_MS, n)],
      ["counters", (n: number) => this.store.purgeCounters(now, n)],
      ["audit", (n: number) => this.store.purgeAudit(now - this.retentionDays * 86_400_000, n)],
    ] as const;
    for (const [name, step] of steps) {
      for (;;) {
        if (performance.now() >= deadline) {
          out.finished = false;
          break;
        }
        const n = await step(PURGE_BATCH);
        out[name] += n;
        if (n < PURGE_BATCH) break;
      }
    }
    return out;
  }

  /**
   * Routine upkeep in one call, for a cron job or several instances at once: works queued revocations,
   * then purges, within `budgetMs` (default 20000). Revocation rows are claimed and purges delete in
   * batches that skip rows another worker holds, so concurrent calls don't repeat each other's work.
   * When `complete` is false the budget ran out; the next call carries on.
   */
  async maintain(options: { budgetMs?: number } = {}): Promise<MaintainResult> {
    const deadline = performance.now() + Math.max(1_000, options.budgetMs ?? 20_000);
    const revocations = { done: 0, retried: 0, gaveUp: 0 };
    let complete = true;
    try {
      for (;;) {
        if (performance.now() >= deadline) {
          complete = false;
          break;
        }
        const pass = await this.revocationPass(50, deadline);
        revocations.done += pass.done;
        revocations.retried += pass.retried;
        revocations.gaveUp += pass.gaveUp;
        if (pass.claimed < 50) break;
      }
      const { finished, ...purged } = await this.purgeWithin(deadline);
      return { revocations, purged, complete: complete && finished };
    } catch (e) {
      this.reportStoreError("maintain", e);
      throw e;
    }
  }

  /** For a readiness probe and for checking that an old key can be retired. Never throws. */
  async health(): Promise<Health> {
    const keyRing = { ok: this.keyRingWorks(), currentKeyId: this.sealer.currentKeyId, keyIds: this.sealer.keyIds };
    const postQuantumTls = postQuantumTlsSupported();
    const started = performance.now();
    try {
      const stats = await withTimeout(this.store.stats(this.sealer.currentKeyId), 3_000);
      return {
        ok: keyRing.ok,
        store: { reachable: true, latencyMs: Math.round(performance.now() - started) },
        keyRing,
        postQuantumTls,
        revocations: { queued: stats.revocationsQueued, oldestAgeMs: stats.oldestRevocationAt === null ? null : Math.max(0, this.now() - stats.oldestRevocationAt) },
        underOtherKey: stats.underOtherKey,
        openBreakers: this.guard.openIssuers(),
        apiAppsWithoutHostClient: this.apiAppsWithoutHostClient(),
      };
    } catch (e) {
      this.reportStoreError("health", e);
      return { ok: false, store: { reachable: false }, keyRing, postQuantumTls, openBreakers: this.guard.openIssuers(), apiAppsWithoutHostClient: this.apiAppsWithoutHostClient() };
    }
  }

  private apiAppsWithoutHostClient(): string[] {
    return this.catalog.filter((a) => api.isOAuthApp(a) && !this.hostClients.has(a.auth.provider)).map((a) => a.id);
  }

  private keyRingWorks(): boolean {
    try {
      return this.sealer.open("grant", ["health"], this.sealer.seal("grant", ["health"], "ok")) === "ok";
    } catch {
      return false;
    }
  }

  /**
   * Re-seals everything under the current key, so an old key can be retired from the ring.
   * `remaining` counts sealed records still under another key: it must reach 0 before the old key is
   * dropped. Queued revocations and open sign-ins are counted too; they are not re-sealed, they drain
   * on their own (sign-ins within 15 minutes, revocations within about a day).
   */
  async reseal(): Promise<{ grants: number; clients: number; remaining: number }> {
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
          if (await this.store.casUpdateGrant(g.principal, g.appId, { version: leased.version, owner }, { sealed, updatedAt: leased.updatedAt })) grants += 1;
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
    for (const c of await this.store.adminListPersonalClients()) {
      if (!this.sealer.isStale(c.sealed)) continue;
      try {
        if (await this.store.updatePersonalClientSealed(c.principal, c.provider, c.sealed, this.sealer.reseal("personal_client", this.personalFields(c.principal, c.provider), c.sealed))) clients += 1;
      } catch {
        /* still opens under its old key while that key is listed */
      }
    }
    const left = (await this.store.stats(this.sealer.currentKeyId)).underOtherKey;
    return { grants, clients, remaining: left.grants + left.clients + left.revocations + left.pending + left.approvals + left.personalClients };
  }
}

type RevokeItem = { endpoint: string; issuer: string; clientKey: string; refreshToken?: string; accessToken: string; api?: { style: "standard" | "slack" } };
type Queued = { id: string; item: RevokeItem };

export function createConnector(config: ConnectorConfig): Connector {
  return new Connector(config);
}
