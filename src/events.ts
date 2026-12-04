import type { FailureCause } from "./failure.js";

/**
 * What `onEvent` receives. Events name the app, the class of failure and the outcome. They never carry
 * a token, a code, a secret, a person's id or any text a server sent.
 */
export type ConnectorEvent =
  /** A refresh did not complete. `backoffMs` is how long this process now refuses to try again for that grant. */
  | { readonly type: "refresh_failed"; readonly appId: string; readonly code: string; readonly cause: FailureCause; readonly backoffMs?: number }
  /** What became of a revocation: sent, left in the queue, scheduled for another try, or abandoned. */
  | { readonly type: "revocation"; readonly appId: string; readonly outcome: "revoked" | "queued" | "retry_scheduled" | "gave_up" }
  /** An issuer's circuit breaker changed state. */
  | { readonly type: "breaker"; readonly issuer: string; readonly state: "open" | "half_open" | "closed" }
  /** A store call failed. `error` is the error's class name only. */
  | { readonly type: "store_error"; readonly operation: string; readonly error: string };

export type EventSink = (event: ConnectorEvent) => void;
