import { randomBytes } from "node:crypto";
import { inputJsonSchema } from "../catalog/api-validate.js";
import type { ApiApp, ApiRequest, ApiTool } from "../catalog/api.js";
import type { CatalogApp } from "../catalog/schema.js";
import { isOAuthApp } from "../oauth/api.js";
import { sha256 } from "../oauth/flow.js";
import { effectiveRisk } from "../policy/index.js";
import { assertPrincipal, AuthorizationRequiredError, ConnectorError, type Principal, type Risk } from "../types.js";
import type { Connector } from "../connector.js";
import { applyCredential, finalize, providerCode, readAnswer, resolveRequest, toolOf } from "../api/run.js";
import { clip, plain } from "../api/shape.js";
import { categoryOf } from "../catalog/categories.js";
import type { CardSpec } from "../cards/spec.js";
import { fieldsPreview } from "../cards/kit.js";
import { cardOfRun, hasCard, previewOf, previewReportOf } from "./cards.js";

export type JsonSchema = Record<string, unknown>;

/** One tool the person can use right now (or a "connect" pseudo-tool for an app they have not connected). */
export interface ToolDescriptor {
  readonly app: string;
  /** The tool's own name; "connect" for the pseudo-tool. */
  readonly tool: string;
  /** What the model calls it: `<app>__<tool>`, or `connect_<app>`. */
  readonly name: string;
  readonly description: string;
  readonly risk: Risk;
  readonly kind: "api" | "connect";
  readonly inputSchema: JsonSchema;
  /** Whether a call can come back with a card: the tool draws its answer, or it changes something and so comes with a preview. */
  readonly hasCard: boolean;
}

export interface ApprovalRequest {
  readonly id: string;
  readonly app: string;
  readonly tool: string;
  readonly risk: Risk;
  /** One line, for the person, in plain words. */
  readonly summary: string;
  /** Where the person approves: this host's own page, tied to their session. */
  readonly approveUrl: string;
  readonly expiresAt: number;
  /**
   * Exactly what will happen, as a card: drawn by the connector from the input this approval is bound to,
   * never from anything the model wrote about it. Show it in your own approval UI.
   */
  readonly preview: CardSpec;
}

export type CallResult =
  | { readonly status: "ok"; readonly result: unknown; readonly truncated?: boolean; /** The answer as a card, when the tool has one. Drawn from the data; no model wrote it. */ readonly card?: CardSpec }
  | { readonly status: "needs_approval"; readonly request: ApprovalRequest }
  | { readonly status: "needs_sign_in"; readonly app: string; readonly url: string; readonly expiresAt: number }
  | { readonly status: "needs_setup"; readonly app: string; readonly url: string }
  | { readonly status: "denied"; readonly reason: string }
  | { readonly status: "error"; readonly code: string; readonly message: string; readonly retryable: boolean };

export interface CallArgs {
  readonly app: string;
  readonly tool: string;
  readonly input?: unknown;
  /** The id of an approval the person has granted for exactly this call. Minted by the connector; the model cannot make one up. */
  readonly approval?: { readonly id: string };
}

export type AppStatus = "connected" | "available" | "needs_setup";

/** One row of a "connectors" page. */
export interface AppListing {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  /** A key a host can map to its own artwork (the app id). */
  readonly icon: string;
  readonly iconUrl?: string;
  readonly category: string;
  readonly kind: "mcp" | "api";
  readonly risk: Risk;
  readonly status: AppStatus;
  /** What to open to act: `connected` has none; `available` signs in; `needs_setup` is the page where the person saves their OAuth client. */
  readonly url?: string;
}

const APPROVAL_TTL_MS = 15 * 60_000;
/** How much of the exact input the approval page prints as JSON under the preview. A request longer than this cannot be approved there. */
const DETAILS_MAX = 200_000;
const b64u = (n: number) => randomBytes(n).toString("base64url");

/** Keys sorted, so the same arguments always give the same text. */
export function canonicalJson(v: unknown): string {
  const walk = (x: unknown): unknown => (Array.isArray(x) ? x.map(walk) : x && typeof x === "object" ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, y]) => [k, walk(y)])) : x);
  return JSON.stringify(walk(v));
}

const normScope = (s: string) => s.toLowerCase().replace(/^https:\/\/graph\.microsoft\.com\//, "");

/** The tools an API app offers a grant: all of them, except those that need a scope the person did not grant. A grant that lists no scopes is trusted. */
export function toolsFor(app: ApiApp, granted: readonly string[]): ApiTool[] {
  if (granted.length === 0) return [...app.tools];
  const have = new Set(granted.map(normScope));
  return app.tools.filter((t) => !t.scopes || t.scopes.some((s) => have.has(normScope(s))));
}

const err = (code: string, message: string, retryable = false): CallResult => ({ status: "error", code, message, retryable });

/** The framework-free surface: which tools a person has, running one through the policy, approvals. */
export class Sdk {
  constructor(private readonly c: Connector) {}

  private get kit() {
    return this.c.kit;
  }

  private descriptor(app: ApiApp, t: ApiTool): ToolDescriptor {
    return { app: app.id, tool: t.name, name: `${app.id}__${t.name}`, description: t.description, risk: t.risk, kind: "api", inputSchema: inputJsonSchema(t), hasCard: hasCard(t) };
  }

  /** The tools this person can use right now: those of the apps they have connected. With `connect`, one `connect_<app>` pseudo-tool per app they could still connect. */
  async tools(principal: Principal, opts: { connect?: boolean } = {}): Promise<ToolDescriptor[]> {
    assertPrincipal(principal);
    const out: ToolDescriptor[] = [];
    const grants = await this.kit.store.listGrants(principal);
    for (const g of grants) {
      const app = this.c.catalog.find((a) => a.id === g.appId);
      if (app?.kind === "api") for (const t of toolsFor(app, g.scopes)) out.push(this.descriptor(app, t));
    }
    if (opts.connect) {
      for (const row of await this.available(principal)) {
        if (row.status === "available") out.push({ app: row.id, tool: "connect", name: `connect_${row.id}`, description: `Connect ${row.name} for the person you are helping. Returns a sign-in link for them to open.`, risk: "read", kind: "connect", inputSchema: { type: "object", properties: {}, additionalProperties: false }, hasCard: false });
      }
    }
    return out;
  }

  /** A directory of every app this host offers this person: connected, available to connect, or needing the person's OAuth client first. */
  async available(principal: Principal): Promise<AppListing[]> {
    assertPrincipal(principal);
    const connected = new Set((await this.kit.store.listGrants(principal)).map((g) => g.appId));
    const out: AppListing[] = [];
    for (const app of this.c.catalog) {
      const row = { id: app.id, name: app.name, description: app.description, icon: app.id, ...(app.icon ? { iconUrl: app.icon } : {}), category: categoryOf(app), kind: app.kind, risk: app.risk } as const;
      if (connected.has(app.id)) {
        out.push({ ...row, status: "connected" });
        continue;
      }
      if (isOAuthApp(app) && !(await this.c.resolveClient(principal, app.auth.provider))) {
        // Nothing can be set up where neither the host nor the person may provide a client.
        if (this.c.canBringOwnClient(app.auth.provider)) out.push({ ...row, status: "needs_setup", url: this.c.setupUrl(app.auth.provider) });
        continue;
      }
      out.push({ ...row, status: "available", url: this.c.connectUrl(app.id) });
    }
    return out;
  }

  private async signInFor(principal: Principal, app: CatalogApp): Promise<CallResult> {
    if (isOAuthApp(app) && !(await this.c.resolveClient(principal, app.auth.provider))) {
      return this.c.canBringOwnClient(app.auth.provider) ? { status: "needs_setup", app: app.id, url: this.c.setupUrl(app.auth.provider) } : { status: "denied", reason: "app_not_available" };
    }
    try {
      const s = await this.c.beginSignIn({ principal, appId: app.id });
      return { status: "needs_sign_in", app: app.id, url: s.startUrl, expiresAt: s.expiresAt };
    } catch (e) {
      return e instanceof ConnectorError ? err(e.code, e.message, e.retryable) : err("internal_error", "Could not start the sign-in.", true);
    }
  }

  /**
   * Runs one tool for a person, through the policy. Reads run. Anything else needs an approval the
   * person gave for exactly this call: without one the answer is `needs_approval`, and nothing is sent.
   * Money and messages ask every time, whatever the host's hook says; a hook can only tighten.
   */
  async call(principal: Principal, args: CallArgs): Promise<CallResult> {
    try {
      assertPrincipal(principal);
      return await this.run(principal, args);
    } catch (e) {
      if (e instanceof AuthorizationRequiredError) {
        const app = this.c.catalog.find((a) => a.id === args?.app);
        return app ? this.signInFor(principal, app) : err("app_unknown", "That app is not available.");
      }
      if (e instanceof ConnectorError) return err(e.code, e.message, e.retryable);
      this.kit.emit({ type: "store_error", operation: "sdk.call", error: e instanceof Error && /^[A-Za-z0-9_.]{1,64}$/.test(e.name) ? e.name : "Error" });
      return err("internal_error", "That did not work. Try again.", true);
    }
  }

  private async run(principal: Principal, args: CallArgs): Promise<CallResult> {
    if (!args || typeof args.app !== "string" || typeof args.tool !== "string") return err("input_invalid", "A call needs an app and a tool.");
    const app = this.c.catalog.find((a) => a.id === args.app);
    if (!app) return err("app_unknown", "That app is not available.");
    const grant = await this.kit.store.getGrant(principal, app.id);

    if (args.tool === "connect") {
      if (grant) return { status: "ok", result: { connected: true, app: app.id } };
      return this.signInFor(principal, app);
    }
    if (app.kind !== "api") return err("unsupported", "This app is used through its MCP connection.");
    const tool = toolOf(app, args.tool);
    if (!tool) return err("tool_unknown", "That tool does not exist.");
    const parsed = tool.input.safeParse(args.input ?? {});
    if (!parsed.success) return err("input_invalid", clip(parsed.error.issues.slice(0, 4).map((i) => `${i.path.join(".") || "input"}: ${i.message}`).join("; "), 400));
    const input = parsed.data;

    if (!grant) return this.signInFor(principal, app);
    if (toolsFor(app, grant.scopes).every((t) => t.name !== tool.name)) return { status: "denied", reason: "scope_not_granted" };

    const { decision, risk } = await this.c.decide({ principal, app, toolName: tool.name });
    if (decision === "deny") return { status: "denied", reason: "not_allowed" };
    if (decision === "ask") {
      const gate = args.approval?.id === undefined ? await this.openRequest(principal, app, tool, input, risk) : await this.consume(principal, app, tool, input, args.approval.id);
      if (gate) return gate;
    }
    await this.kit.limit(`api:${sha256(JSON.stringify([principal.issuer, principal.id]))}`, 60_000, this.kit.limits.apiCallsPerPrincipalPerMinute);
    return this.execute(principal, app, tool, input, risk);
  }

  // ---- approvals ----
  private fields = (p: Principal, appId: string, id: string) => [p.issuer, p.id, appId, id];
  private approveUrl = (id: string) => `${this.c.baseOrigin}${this.c.approvePath}/${encodeURIComponent(id)}`;

  private async openRequest(principal: Principal, app: ApiApp, tool: ApiTool, input: unknown, risk: Risk): Promise<CallResult> {
    const now = this.kit.now();
    await this.kit.limit(`approval:${sha256(JSON.stringify([principal.issuer, principal.id]))}`, 3_600_000, this.kit.limits.approvalsPerPrincipalPerHour);
    let summary: string;
    try {
      summary = tool.summarize ? tool.summarize(input) : `${tool.name} in ${app.name}`;
    } catch {
      summary = `${tool.name} in ${app.name}`;
    }
    summary = clip(plain(summary), 300);
    // What is sealed is this text, and the preview is drawn from it read back, so the two cannot differ.
    const bound = canonicalJson(input);
    const id = b64u(16);
    await this.kit.store.insertApproval({
      id,
      principal,
      appId: app.id,
      tool: tool.name,
      risk,
      sealed: this.kit.sealer.seal("approval", this.fields(principal, app.id, id), JSON.stringify({ tool: tool.name, input: bound, summary })),
      status: "pending",
      createdAt: now,
      expiresAt: now + APPROVAL_TTL_MS,
    });
    await this.kit.audit.write({ type: "approval_requested", principal, appId: app.id, tool: tool.name, risk });
    return { status: "needs_approval", request: { id, app: app.id, tool: tool.name, risk, summary, approveUrl: this.approveUrl(id), expiresAt: now + APPROVAL_TTL_MS, preview: previewOf(app, tool, tool.name, JSON.parse(bound)) } };
  }

  /** Uses up an approval for this exact call. Returns undefined when the call may go ahead, else what to answer. */
  private async consume(principal: Principal, app: ApiApp, tool: ApiTool, input: unknown, id: string): Promise<CallResult | undefined> {
    const rec = typeof id === "string" && id.length <= 64 ? await this.kit.store.getApproval(principal, id) : undefined;
    const invalid: CallResult = { status: "denied", reason: "approval_invalid" };
    if (!rec || rec.appId !== app.id || rec.tool !== tool.name || this.kit.now() >= rec.expiresAt) return invalid;
    let held: { tool: string; input: string; summary: string };
    try {
      held = JSON.parse(this.kit.sealer.open("approval", this.fields(principal, app.id, id), rec.sealed));
    } catch {
      return invalid;
    }
    // The approval is for these arguments and no others.
    if (held.tool !== tool.name || held.input !== canonicalJson(input)) return invalid;
    // The preview is drawn again from the sealed input (which the call's input has just been checked against).
    if (rec.status === "pending") return { status: "needs_approval", request: { id, app: app.id, tool: tool.name, risk: rec.risk, summary: held.summary, approveUrl: this.approveUrl(id), expiresAt: rec.expiresAt, preview: previewOf(app, tool, tool.name, JSON.parse(held.input)) } };
    if (rec.status === "denied") return { status: "denied", reason: "person_declined" };
    if (rec.status !== "approved") return invalid;
    // Single use: only one caller moves it from approved to used.
    return (await this.kit.store.transitionApproval(principal, id, ["approved"], "used", this.kit.now())) ? undefined : invalid;
  }

  /**
   * What the approval page shows the person. Only that person (by principal) can read it. `preview` is
   * drawn here from the sealed input the approval is bound to, so it cannot differ from what will run;
   * `details` is that same input as JSON. `complete` is false when the preview had to cut something (show
   * the details too); `reviewable` is false when even the details are too long to show in full, and then
   * the connector's page does not offer to approve.
   */
  async getApproval(principal: Principal, id: string): Promise<{ id: string; app: string; appName: string; tool: string; risk: Risk; summary: string; details: string; preview: CardSpec; complete: boolean; reviewable: boolean; status: "pending" | "approved" | "denied" | "used" | "expired"; expiresAt: number } | undefined> {
    assertPrincipal(principal);
    const rec = typeof id === "string" && id.length <= 64 ? await this.kit.store.getApproval(principal, id) : undefined;
    const app = rec ? this.c.catalog.find((a) => a.id === rec.appId) : undefined;
    if (!rec || !app) return undefined;
    try {
      const held = JSON.parse(this.kit.sealer.open("approval", this.fields(principal, rec.appId, id), rec.sealed)) as { input: string; summary: string };
      const input: unknown = JSON.parse(held.input);
      const drawn = app.kind === "api" ? previewReportOf(app, toolOf(app, rec.tool), rec.tool, input) : { card: fieldsPreview(held.summary, app.name, input), complete: false };
      const json = JSON.stringify(input, null, 2);
      const reviewable = json.length <= DETAILS_MAX;
      return { id, app: app.id, appName: app.name, tool: rec.tool, risk: rec.risk, summary: held.summary, details: clip(json, DETAILS_MAX), preview: drawn.card, complete: drawn.complete && reviewable, reviewable, status: this.kit.now() >= rec.expiresAt ? "expired" : rec.status, expiresAt: rec.expiresAt };
    } catch {
      return undefined;
    }
  }

  /**
   * The person approves one pending request. Call this only from something that knows who the person
   * is (the connector's own approval page does; so may your own signed-in UI). The agent never calls it.
   */
  async approve(principal: Principal, id: string): Promise<boolean> {
    return this.decideApproval(principal, id, "approved");
  }

  async declineApproval(principal: Principal, id: string): Promise<boolean> {
    return this.decideApproval(principal, id, "denied");
  }

  private async decideApproval(principal: Principal, id: string, to: "approved" | "denied"): Promise<boolean> {
    assertPrincipal(principal);
    if (typeof id !== "string" || id.length > 64) return false;
    const rec = await this.kit.store.getApproval(principal, id);
    const ok = !!rec && (await this.kit.store.transitionApproval(principal, id, ["pending"], to, this.kit.now()));
    if (ok) await this.kit.audit.write({ type: "approval_decided", principal, appId: rec!.appId, tool: rec!.tool, risk: rec!.risk, code: to });
    return ok;
  }

  // ---- running a tool ----
  /** Sends one request for a tool: the token (refreshed if need be), one retry after a rejected token, and the provider's failures turned into results. */
  private async send(principal: Principal, app: ApiApp, tool: ApiTool, built: ReturnType<typeof resolveRequest>, audit: (code: string) => Promise<boolean>): Promise<{ answer: Awaited<ReturnType<typeof readAnswer>>; token: string } | CallResult> {
    for (let attempt = 0; ; attempt += 1) {
      const access = await this.c.getAccessToken(principal, app.id); // AuthorizationRequiredError becomes needs_sign_in
      const target = { url: new URL(built.url), headers: { ...built.headers, accept: "application/json, text/plain;q=0.8" } };
      applyCredential(app, access.token, target);
      let res: Response;
      try {
        res = await this.c.apiFetch(target.url, { method: built.method, headers: target.headers, ...(built.body !== undefined ? { body: built.body } : {}) });
      } catch (e) {
        const code = e instanceof ConnectorError ? e.code : "network_error";
        await audit(code);
        return err(code === "response_too_large" ? "response_too_large" : code === "timeout" ? "timeout" : "network_error", code === "response_too_large" ? "The answer was larger than this connector reads. Ask for less." : "The app could not be reached.", code !== "response_too_large");
      }
      const answer = await readAnswer(res);
      const authFailed = app.authFailed ? app.authFailed(answer.status, answer.body) : answer.status === 401;
      if (authFailed) {
        if (attempt === 0 && app.auth.type === "oauth2") {
          // The server rejected the token: expire it so the next lookup refreshes (or asks to sign in), then try once more.
          await this.c.invalidate(principal, app.id);
          continue;
        }
        await audit("unauthorized");
        if (app.auth.type === "apiKey") return err("key_rejected", "The app rejected the saved key. The person needs to connect again.");
        return this.signInFor(principal, app);
      }
      if (answer.status === 429) {
        await audit("rate_limited");
        return { status: "error", code: "provider_rate_limited", message: answer.retryAfterSeconds !== undefined ? `The app asked to wait ${answer.retryAfterSeconds} seconds.` : "The app is limiting requests. Try again shortly.", retryable: true };
      }
      const failure = app.errorCode ? app.errorCode(answer.status, answer.body) : undefined;
      if (answer.status >= 400 || failure) {
        const code = failure ?? providerCode(answer.body) ?? `http_${answer.status}`;
        await audit(`http_${Math.floor(answer.status / 100)}xx`);
        // A machine code only: free text from the provider is not passed on.
        return { status: "error", code: /^[A-Za-z0-9_.:-]{1,64}$/.test(code) ? code : `http_${answer.status}`, message: answer.status >= 500 ? "The app had a problem. Try again shortly." : "The app refused that request.", retryable: answer.status >= 500 };
      }
      return { answer, token: access.token };
    }
  }

  private async execute(principal: Principal, app: ApiApp, tool: ApiTool, input: unknown, risk: Risk): Promise<CallResult> {
    const audit = (code: string) => this.kit.audit.write({ type: "tool_call", principal, appId: app.id, tool: tool.name, risk, code });
    let request: ApiRequest;
    let built: ReturnType<typeof resolveRequest>;
    try {
      request = tool.request(input);
      built = resolveRequest(app, request, this.c.allowInsecureLocalhost);
    } catch (e) {
      await audit(e instanceof ConnectorError ? e.code : "request_invalid");
      return err(e instanceof ConnectorError ? e.code : "request_invalid", "This tool could not build its request.");
    }
    // At most two requests: the one the tool starts with, and one it builds from that answer (to look before it writes).
    for (let step = 0; ; step += 1) {
      const sent = await this.send(principal, app, tool, built, audit);
      if (!("answer" in sent)) return sent;
      const { answer, token } = sent;
      if (step === 0 && tool.next) {
        try {
          request = tool.next(answer.body, input);
          built = resolveRequest(app, request, this.c.allowInsecureLocalhost);
        } catch (e) {
          const code = e instanceof ConnectorError ? e.code : "request_invalid";
          await audit(code);
          return err(code, e instanceof ConnectorError ? e.message : "This tool could not build its request.");
        }
        continue;
      }
      let shaped: unknown;
      try {
        shaped = tool.shape ? tool.shape(answer.body, { input, status: answer.status, contentType: answer.contentType, carry: request.carry }) : answer.body;
      } catch {
        await audit("shape_failed");
        return err("shape_failed", "The app's answer could not be read.");
      }
      const out = finalize(shaped ?? { ok: true }, token);
      await audit("ok");
      // Drawn from the answer as the caller gets it: shaped, cut to size, the token already taken out.
      const card = cardOfRun(app, tool, out.result, input, out.truncated);
      return { status: "ok", result: out.result, ...(out.truncated ? { truncated: true } : {}), ...(card ? { card } : {}) };
    }
  }
}
