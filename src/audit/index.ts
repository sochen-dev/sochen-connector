import { randomUUID } from "node:crypto";
import type { Store } from "../store/types.js";
import type { Decision, Principal, Risk } from "../types.js";
import { DECISIONS, RISKS } from "../types.js";

/** Everything that gets recorded. There is no field for a token, an argument or free text. */
export type AuditType =
  | "signin_started"
  | "signin_completed"
  | "signin_failed"
  | "refresh"
  | "refresh_failed"
  | "grant_expired"
  | "grant_replaced"
  | "revoke"
  | "revoke_failed"
  | "delete"
  | "account_deleted"
  | "tool_decision";

export interface AuditEvent {
  readonly type: AuditType;
  readonly principal: Principal;
  readonly appId?: string;
  readonly tool?: string;
  readonly risk?: Risk;
  readonly decision?: Decision;
  /** A short reason code, never server text. */
  readonly code?: string;
}

const SAFE_ID = /^[A-Za-z0-9._:-]{1,128}$/;
const SAFE_CODE = /^[a-z0-9_]{1,48}$/;

/** Writes events. A failed write is reported to `onError` (name only) and never blocks the caller. */
export class AuditWriter {
  constructor(
    private readonly store: Store,
    private readonly now: () => number,
    private readonly onError?: (name: string) => void,
  ) {}

  async write(event: AuditEvent): Promise<void> {
    try {
      await this.store.appendAudit({
        id: randomUUID(),
        at: this.now(),
        principal: event.principal,
        type: event.type,
        ...(event.appId && SAFE_ID.test(event.appId) ? { appId: event.appId } : {}),
        ...(event.tool ? { tool: SAFE_ID.test(event.tool) ? event.tool : "invalid-name" } : {}),
        ...(event.risk && RISKS.includes(event.risk) ? { risk: event.risk } : {}),
        ...(event.decision && DECISIONS.includes(event.decision) ? { decision: event.decision } : {}),
        ...(event.code ? { code: SAFE_CODE.test(event.code) ? event.code : "other" } : {}),
      });
    } catch (e) {
      try {
        this.onError?.(e instanceof Error ? e.name : "Error");
      } catch {
        /* the callback is the host's; ignore its failures */
      }
    }
  }
}
