import {
  ConnectionAuthorizationFailedError,
  ConnectionAuthorizationRequiredError,
  defineDynamic,
  defineInteractiveAuthorization,
  defineMcpClientConnection,
  type McpClientConnectionDefinition,
} from "eve/connections";
import type { ApprovalContext, ApprovalStatus } from "eve/tools/approval";
import type { CatalogApp, McpApp } from "../catalog/schema.js";
import type { Connector } from "../connector.js";
import { AuthorizationRequiredError, ConnectorError, isConnectorError, type Principal } from "../types.js";

export interface EveOptions {
  /**
   * "always" (default): an "act" tool asks every call. "once": it asks the first time in a
   * session and then runs for that tool name. Money and message always ask, whatever this says.
   */
  readonly actApproval?: "always" | "once";
}

/** eve's path for connection callbacks: the only place on the host eve's callbackUrl may point. */
const EVE_CALLBACK_PREFIX = "/eve/v1/connections/";

type EveUser = { readonly type: "app" } | { readonly type: "user"; readonly id: string; readonly issuer?: string };

function toPrincipal(app: CatalogApp, p: EveUser): Principal {
  if (p.type !== "user" || !p.issuer || !p.id) {
    throw new ConnectionAuthorizationFailedError(app.id, { reason: "principal_required", retryable: false });
  }
  return { issuer: p.issuer, id: p.id };
}

/** Maps what the core raises to what eve understands. Messages stay fixed; nothing from a server passes through. */
function toEve(app: CatalogApp, e: unknown): never {
  if (e instanceof AuthorizationRequiredError) throw new ConnectionAuthorizationRequiredError(app.id);
  if (isConnectorError(e)) {
    throw new ConnectionAuthorizationFailedError(app.id, { reason: e.code, retryable: e.retryable && e.code !== "access_denied" });
  }
  throw new ConnectionAuthorizationFailedError(app.id, { reason: "internal_error", retryable: true });
}

function sessionPrincipal(auth: { principalType: string; principalId: string; issuer?: string; authenticator: string } | null | undefined): Principal | null {
  if (!auth || auth.principalType !== "user") return null;
  const issuer = auth.issuer ?? auth.authenticator;
  return issuer && auth.principalId ? { issuer, id: auth.principalId } : null;
}

/** The eve authorization for one catalog app. Exported so tests can drive it without the eve runtime. */
export function authorizationFor(connector: Connector, app: McpApp) {
  return defineInteractiveAuthorization<{ pendingId: string }>({
    displayName: app.name,
    getToken: async ({ principal }) => {
      const who = toPrincipal(app, principal);
      try {
        const t = await connector.getAccessToken(who, app.id);
        return { token: t.token, ...(t.expiresAt !== undefined ? { expiresAt: t.expiresAt } : {}) };
      } catch (e) {
        return toEve(app, e);
      }
    },
    startAuthorization: async ({ principal, callbackUrl }) => {
      const who = toPrincipal(app, principal);
      try {
        const s = await connector.beginSignIn({ principal: who, appId: app.id, callbackUrl, callbackPathPrefix: EVE_CALLBACK_PREFIX });
        // The person opens the connector's own start page, never the authorization server directly.
        return { challenge: { url: s.startUrl, displayName: app.name, expiresAt: new Date(s.expiresAt).toISOString() }, resume: { pendingId: s.pendingId } };
      } catch (e) {
        return toEve(app, e);
      }
    },
    completeAuthorization: async ({ principal, resume, callback }) => {
      const who = toPrincipal(app, principal);
      // The query is a lookup hint only. What happened is read from what the callback stored.
      const hint = callback.params.connector;
      if (!resume?.pendingId || hint !== resume.pendingId) {
        throw new ConnectionAuthorizationFailedError(app.id, { reason: "callback_mismatch", retryable: true });
      }
      try {
        const t = await connector.completeSignIn({ principal: who, appId: app.id, pendingId: resume.pendingId });
        return { token: t.token, ...(t.expiresAt !== undefined ? { expiresAt: t.expiresAt } : {}) };
      } catch (e) {
        return toEve(app, e);
      }
    },
    // The server rejected the access token: make the next getToken refresh (or ask to sign in again).
    evict: async ({ principal }) => {
      try {
        await connector.invalidate(toPrincipal(app, principal), app.id);
      } catch {
        /* best effort */
      }
    },
  });
}

/**
 * The approval policy for one app: a function, never a name eve would compile into a call. Allow
 * becomes "not-applicable", ask becomes "user-approval", deny becomes a denial the model sees.
 */
export function approvalFor(connector: Connector, app: CatalogApp, options: EveOptions = {}) {
  return async (ctx: ApprovalContext): Promise<ApprovalStatus> => {
    const principal = sessionPrincipal(ctx.session.auth.current as never);
    if (!principal) return { type: "denied", reason: "Sign in to use this app." };
    const prefix = `${app.id}__`;
    const toolName = ctx.toolName.startsWith(prefix) ? ctx.toolName.slice(prefix.length) : ctx.toolName;
    const { decision, risk } = await connector.decide({ principal, app, toolName });
    if (decision === "deny") return { type: "denied", reason: "This action isn't allowed." };
    if (decision === "allow") return "not-applicable";
    if (risk === "act" && options.actApproval === "once" && ctx.approvedTools?.has(ctx.toolName)) return "not-applicable";
    return "user-approval";
  };
}

export function connectionFor(connector: Connector, app: McpApp, principal: Principal, options: EveOptions = {}): McpClientConnectionDefinition {
  return defineMcpClientConnection({
    url: app.url,
    description: app.description,
    // Non-secret, and different for a different person, app or server address.
    instanceKey: JSON.stringify([principal.issuer, principal.id, app.id, app.url]),
    auth: authorizationFor(connector, app),
    approval: approvalFor(connector, app, options),
  });
}

/**
 * One dynamic connection set: every catalog app, for the signed-in person. Using one they haven't
 * connected starts eve's in-chat sign-in; every call goes through the approval policy.
 *
 * Put it at `agent/connections/apps.ts`: `export default connectorConnections(connector)`.
 */
export function connectorConnections(connector: Connector, options: EveOptions = {}) {
  return defineDynamic({
    events: {
      "turn.started": async (_event, ctx) => {
        const principal = sessionPrincipal(ctx.session.auth.current as never);
        if (!principal) return null;
        return Object.fromEntries(connector.catalog.flatMap((app) => (app.kind === "mcp" ? [app] : [])).map((app) => [app.id, connectionFor(connector, app, principal, options)]));
      },
    },
  });
}

export { ConnectorError };
