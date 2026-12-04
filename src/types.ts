/** How dangerous a tool call is. Order matters: later is riskier. */
export const RISKS = ["read", "act", "money", "message"] as const;
export type Risk = (typeof RISKS)[number];

/** What the policy decides for one tool call. Order matters: later is stricter. */
export const DECISIONS = ["allow", "ask", "deny"] as const;
export type Decision = (typeof DECISIONS)[number];

/** A person, identified by who vouches for them (issuer) and their id there. Never an app. */
export interface Principal {
  readonly issuer: string;
  readonly id: string;
}

export function assertPrincipal(p: Principal): void {
  const ok = (s: unknown) => typeof s === "string" && s.length > 0 && s.length <= 256 && !/[\u0000-\u001f\u007f]/.test(s);
  if (!p || !ok(p.issuer) || !ok(p.id)) throw new ConnectorError("principal_invalid", "A principal needs an issuer and an id.");
}

export function samePrincipal(a: Principal, b: Principal): boolean {
  return a.issuer === b.issuer && a.id === b.id;
}

/**
 * Every failure the library raises on purpose. `code` is a short stable string; the message is
 * fixed text and never carries tokens, codes, server error bodies or arguments.
 */
export class ConnectorError extends Error {
  readonly code: string;
  readonly retryable: boolean;
  constructor(code: string, message: string, retryable = false) {
    super(message);
    this.name = "ConnectorError";
    this.code = code;
    this.retryable = retryable;
  }
}

/** The person has no usable sign-in for this app. */
export class AuthorizationRequiredError extends ConnectorError {
  readonly appId: string;
  constructor(appId: string) {
    super("authorization_required", "Sign-in required.");
    this.name = "AuthorizationRequiredError";
    this.appId = appId;
  }
}

export function isConnectorError(e: unknown): e is ConnectorError {
  return e instanceof ConnectorError;
}
