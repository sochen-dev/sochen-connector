import type { Principal, Risk, Decision } from "../types.js";

export interface GrantRecord {
  readonly principal: Principal;
  readonly appId: string;
  /** Sealed (kind "grant"): tokens, validated endpoints, client key, resource and issuer. */
  readonly sealed: string;
  /** When the access token expires, ms since epoch; null when the server didn't say. */
  readonly expiresAt: number | null;
  readonly scopes: readonly string[];
  readonly clientKey: string;
  /** The pending sign-in that wrote this grant. */
  readonly writtenBy: string;
  readonly version: number;
  readonly leaseOwner: string | null;
  readonly leaseExpires: number | null;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export type PendingStatus = "created" | "started" | "completing" | "succeeded" | "failed";

export interface PendingRecord {
  /** Public id: appears in URLs and in the hint eve's hook receives. Not the OAuth `state`. */
  readonly id: string;
  readonly principal: Principal;
  readonly appId: string;
  /** SHA-256 of the OAuth `state`. The state itself is never stored. */
  readonly stateHash: string;
  /** Sealed (kind "pending"): verifier, authorize URL, eve's callback URL, client key, validated server. */
  readonly sealed: string;
  readonly status: PendingStatus;
  /** SHA-256 of the nonce in the browser's cookie. */
  readonly nonceHash: string | null;
  /** A short reason code once the sign-in failed. */
  readonly outcome: string | null;
  readonly createdAt: number;
  readonly expiresAt: number;
}

export interface ClientRecord {
  /** Hash of (authorization server issuer, redirect URI): one client per server and redirect URI, shared by everyone. */
  readonly key: string;
  readonly issuer: string;
  readonly redirectUri: string;
  /** Sealed (kind "client"): the registration, including any secret. */
  readonly sealed: string;
  readonly createdAt: number;
}

export interface AuditRecord {
  readonly id: string;
  readonly at: number;
  readonly principal: Principal;
  readonly type: string;
  readonly appId?: string;
  readonly tool?: string;
  readonly risk?: Risk;
  readonly decision?: Decision;
  readonly code?: string;
}

export interface RevocationRecord {
  readonly id: string;
  readonly principal: Principal;
  readonly appId: string;
  /** Sealed (kind "revocation"): the endpoint, client and tokens to revoke. */
  readonly sealed: string;
  readonly attempts: number;
  readonly nextAt: number;
  readonly createdAt: number;
}

export type ApprovalStatus = "pending" | "approved" | "denied" | "used";

/** One request to approve one exact call. */
export interface ApprovalRecord {
  readonly id: string;
  readonly principal: Principal;
  readonly appId: string;
  readonly tool: string;
  readonly risk: Risk;
  /** Sealed (kind "approval"): the tool, its arguments and a short summary for the person. */
  readonly sealed: string;
  readonly status: ApprovalStatus;
  readonly createdAt: number;
  readonly expiresAt: number;
}

/** A person's own OAuth client for a provider. */
export interface PersonalClientRecord {
  readonly principal: Principal;
  readonly provider: string;
  /** Sealed (kind "personal_client"): the client id and secret. */
  readonly sealed: string;
  /** Hash of the client id: grants remember which client issued them. */
  readonly fingerprint: string;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface GrantPatch {
  readonly sealed?: string;
  /** A whole number of milliseconds (or null). A fractional or out-of-range value is an error in every store. */
  readonly expiresAt?: number | null;
  readonly scopes?: readonly string[];
  /** When the change was made, ms since epoch. Defaults to the store's own clock. */
  readonly updatedAt?: number;
}

/** What `health()` needs from the store, counted in one round trip. */
export interface StoreStats {
  /** Revocations waiting in the queue, claimed or not. */
  readonly revocationsQueued: number;
  /** `createdAt` of the oldest queued revocation. */
  readonly oldestRevocationAt: number | null;
  /** Sealed records that are not under the key id asked about, or are in the old v1 format. */
  readonly underOtherKey: { readonly grants: number; readonly clients: number; readonly revocations: number; readonly pending: number; readonly approvals: number; readonly personalClients: number };
}

/**
 * Persistence. Everything about a person is read and written through their principal; the few
 * lookups by capability (a pending sign-in by its id or state hash) return a record only to
 * someone who holds that unguessable value. Updates are compare-and-set, never upserts, and no
 * method holds a transaction open across network calls.
 */
export interface Store {
  getClient(key: string): Promise<ClientRecord | undefined>;
  /** Inserts, or returns the record that already exists under the key. */
  insertClient(record: ClientRecord): Promise<ClientRecord>;
  /** Replaces the sealed value only if it is still `expected` (used by reseal). */
  updateClientSealed(key: string, expected: string, sealed: string): Promise<boolean>;
  listClients(): Promise<ClientRecord[]>;

  insertPending(record: PendingRecord): Promise<void>;
  getPending(id: string): Promise<PendingRecord | undefined>;
  getPendingFor(principal: Principal, id: string): Promise<PendingRecord | undefined>;
  getPendingByStateHash(stateHash: string): Promise<PendingRecord | undefined>;
  /** Moves a pending sign-in from one of `from` to a new state, atomically. False when it wasn't in one of those states. */
  transitionPending(id: string, from: readonly PendingStatus[], patch: { status: PendingStatus; nonceHash?: string | null; outcome?: string | null; sealed?: string }): Promise<boolean>;
  /** Sign-ins this person started since `since` that are still open (created or started). Finished ones don't count. */
  countPendingSince(principal: Principal, since: number): Promise<number>;
  deletePendingFor(principal: Principal): Promise<number>;
  /** Deletes up to `limit` sign-ins that expired at or before `before` (all of them when no limit is given). Returns how many. */
  purgeExpiredPending(before: number, limit?: number): Promise<number>;

  getGrant(principal: Principal, appId: string): Promise<GrantRecord | undefined>;
  listGrants(principal: Principal): Promise<GrantRecord[]>;
  /**
   * Stores a new grant. Never replaces: returns undefined when this person already has a grant for
   * the app, or when the pending sign-in `writtenBy` is no longer in the "succeeded" state (it was
   * purged with the account, say). The check and the insert are one atomic step.
   */
  insertGrant(record: Omit<GrantRecord, "version" | "leaseOwner" | "leaseExpires">): Promise<GrantRecord | undefined>;
  /**
   * Replaces the existing grant under the lease `expect.owner` holds, if its version is unchanged
   * and the pending sign-in `writtenBy` is still "succeeded". Bumps the version, clears the lease.
   */
  casReplaceGrant(principal: Principal, appId: string, expect: { version: number; owner: string }, record: Omit<GrantRecord, "version" | "leaseOwner" | "leaseExpires">): Promise<boolean>;
  /**
   * Takes the refresh/delete lease if it is free or expired. Returns the grant as it is now. A store
   * with its own clock (Postgres, by default) judges "expired" by that clock, not by `now`, so app
   * servers whose clocks differ can't both think the lease is theirs.
   */
  acquireLease(principal: Principal, appId: string, owner: string, now: number, ttlMs: number): Promise<GrantRecord | undefined>;
  releaseLease(principal: Principal, appId: string, owner: string): Promise<void>;
  /** Applies the patch if the lease is still `owner`'s and the version is unchanged; bumps the version and clears the lease. */
  casUpdateGrant(principal: Principal, appId: string, expect: { version: number; owner: string }, patch: GrantPatch): Promise<boolean>;
  /** Deletes the grant if the lease is `owner`'s (and the version, when given, is unchanged). */
  casDeleteGrant(principal: Principal, appId: string, expect: { owner: string; version?: number }): Promise<boolean>;
  /** Makes the access token count as expired, so the next use refreshes. */
  expireGrant(principal: Principal, appId: string): Promise<void>;
  /** Maintenance: every grant exactly once across pages, after the given cursor (the `next` of the previous page). */
  adminListGrants(after: string | undefined, limit: number): Promise<{ grants: GrantRecord[]; next?: string }>;

  enqueueRevocation(record: RevocationRecord): Promise<void>;
  /** Revocations due at `now`, oldest first. Read only: it claims nothing. */
  dueRevocations(now: number, limit: number): Promise<RevocationRecord[]>;
  /**
   * Takes up to `limit` due revocations that nobody else has claimed, and keeps them from being
   * handed out again for `claimMs`. Two callers at once never get the same row. Rescheduling or
   * deleting a row ends its claim.
   */
  claimRevocations(now: number, limit: number, claimMs: number): Promise<RevocationRecord[]>;
  /** Sets the next attempt and ends the claim. */
  rescheduleRevocation(id: string, attempts: number, nextAt: number): Promise<void>;
  deleteRevocation(id: string): Promise<void>;
  deleteRevocationsFor(principal: Principal): Promise<number>;

  insertApproval(record: ApprovalRecord): Promise<void>;
  getApproval(principal: Principal, id: string): Promise<ApprovalRecord | undefined>;
  /** Moves the approval from one of `from` to `to`, atomically, only while it has not expired at `now`. False otherwise. */
  transitionApproval(principal: Principal, id: string, from: readonly ApprovalStatus[], to: ApprovalStatus, now: number): Promise<boolean>;
  /** Approvals this person created since `since` (any status). */
  countApprovalsSince(principal: Principal, since: number): Promise<number>;
  deleteApprovalsFor(principal: Principal): Promise<number>;
  purgeApprovals(before: number, limit?: number): Promise<number>;

  getPersonalClient(principal: Principal, provider: string): Promise<PersonalClientRecord | undefined>;
  /** Saves the person's client for the provider, replacing any earlier one. */
  putPersonalClient(record: PersonalClientRecord): Promise<void>;
  /** Replaces the sealed value only if it is still `expected` (reseal). */
  updatePersonalClientSealed(principal: Principal, provider: string, expected: string, sealed: string): Promise<boolean>;
  deletePersonalClient(principal: Principal, provider: string): Promise<boolean>;
  listPersonalClients(principal: Principal): Promise<PersonalClientRecord[]>;
  deletePersonalClientsFor(principal: Principal): Promise<number>;
  /** Maintenance: every personal client (a small table), for reseal. */
  adminListPersonalClients(): Promise<PersonalClientRecord[]>;

  appendAudit(record: AuditRecord): Promise<void>;
  listAudit(principal: Principal, limit: number): Promise<AuditRecord[]>;
  purgeAudit(before: number, limit?: number): Promise<number>;

  /** Adds one to a fixed-window counter and returns the count in the current window. */
  bumpCounter(key: string, windowMs: number, now: number): Promise<number>;
  /** Deletes up to `limit` counters whose window has ended. */
  purgeCounters(now: number, limit?: number): Promise<number>;

  /** Counts for `health()`. `keyId` is the ring's current key. */
  stats(keyId: string): Promise<StoreStats>;
}
