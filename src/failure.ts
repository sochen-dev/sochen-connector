import { ConnectorError } from "./types.js";

/** Why a call to an app's server failed, in classes that are safe to log: never a body, a header value or a token. */
export type FailureKind = "network" | "timeout" | "http_status" | "invalid_grant" | "invalid_client" | "blocked" | "invalid_response" | "breaker_open" | "other";

export interface FailureCause {
  readonly kind: FailureKind;
  /** The HTTP status, for `http_status`. */
  readonly status?: number;
}

/** A retryable failure that carries what was seen on the wire. */
export class Unavailable extends ConnectorError {
  constructor(code: string, message: string, readonly failure: FailureCause, readonly retryAfterMs?: number) {
    super(code, message, true);
    this.name = "Unavailable";
  }
}

export const MAX_RETRY_AFTER_MS = 15 * 60_000;

/** Retry-After as milliseconds (seconds or an HTTP date), capped. Undefined when absent or unusable. */
export function parseRetryAfter(value: string | null, now: number): number | undefined {
  if (!value) return undefined;
  const ms = /^\d{1,7}$/.test(value.trim()) ? Number(value) * 1000 : Date.parse(value) - now;
  return Number.isFinite(ms) ? Math.min(Math.max(0, ms), MAX_RETRY_AFTER_MS) : undefined;
}

/** Wraps a fetch so what happened on the wire (status, Retry-After, error class) can be read after the SDK has swallowed it. */
export function spyFetch(fetchFn: typeof fetch, now: () => number) {
  const seen: { status?: number; retryAfterMs?: number; errorCode?: string } = {};
  const spy = (async (input: string | URL | Request, init?: RequestInit) => {
    try {
      const res = await fetchFn(input, init);
      seen.status = res.status;
      seen.retryAfterMs = parseRetryAfter(res.headers.get("retry-after"), now());
      return res;
    } catch (e) {
      seen.errorCode = e instanceof ConnectorError ? e.code : "network_error";
      throw e;
    }
  }) as typeof fetch;
  return { fetch: spy, cause: (): FailureCause => causeOf(seen), retryAfterMs: () => seen.retryAfterMs };
}

function causeOf(seen: { status?: number; errorCode?: string }): FailureCause {
  switch (seen.errorCode) {
    case undefined:
      break;
    case "timeout":
    case "aborted":
      return { kind: "timeout" };
    case "address_blocked":
    case "url_not_https":
    case "url_invalid":
    case "redirect_refused":
    case "too_many_redirects":
      return { kind: "blocked" };
    case "response_too_large":
      return { kind: "invalid_response" };
    default:
      return { kind: "network" };
  }
  return seen.status !== undefined && seen.status >= 400 ? { kind: "http_status", status: seen.status } : { kind: "other" };
}
