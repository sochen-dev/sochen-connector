import type { Principal } from "../types.js";
import type { ApprovalRecord, ApprovalStatus, PersonalClientRecord, AuditRecord, ClientRecord, GrantPatch, GrantRecord, PendingRecord, RevocationRecord, Store, StoreStats } from "./types.js";

const pk = (p: Principal, appId: string) => JSON.stringify([p.issuer, p.id, appId]);
const pkey = (p: Principal) => JSON.stringify([p.issuer, p.id]);
const clone = <T>(v: T): T => structuredClone(v);

/** Postgres refuses a fractional or out-of-range time in a bigint column; so does this store, or tests here would pass where production fails. */
function whole(...values: readonly (number | null | undefined)[]): void {
  for (const v of values) if (v !== null && v !== undefined && !Number.isSafeInteger(v)) throw new Error("invalid input syntax for type bigint");
}
const keyId = (sealed: string) => sealed.split(".")[1];

/** For tests and local work. Single process only. */
export class MemoryStore implements Store {
  private clients = new Map<string, ClientRecord>();
  private pending = new Map<string, PendingRecord>();
  private grants = new Map<string, GrantRecord>();
  private revocations = new Map<string, RevocationRecord>();
  private claims = new Map<string, number>();
  private approvals = new Map<string, ApprovalRecord>();
  private personal = new Map<string, PersonalClientRecord>();
  private audit: AuditRecord[] = [];
  private counters = new Map<string, { start: number; windowMs: number; count: number }>();

  async getClient(key: string) {
    return clone(this.clients.get(key));
  }
  async insertClient(record: ClientRecord) {
    const existing = this.clients.get(record.key);
    if (existing) return clone(existing);
    this.clients.set(record.key, clone(record));
    return clone(record);
  }
  async updateClientSealed(key: string, expected: string, sealed: string) {
    const c = this.clients.get(key);
    if (!c || c.sealed !== expected) return false;
    this.clients.set(key, { ...c, sealed });
    return true;
  }
  async listClients() {
    return clone([...this.clients.values()]);
  }

  async insertPending(record: PendingRecord) {
    whole(record.createdAt, record.expiresAt);
    if (this.pending.has(record.id)) throw new Error("duplicate pending id");
    for (const p of this.pending.values()) if (p.stateHash === record.stateHash) throw new Error("duplicate state hash");
    this.pending.set(record.id, clone(record));
  }
  async getPending(id: string) {
    return clone(this.pending.get(id));
  }
  async getPendingFor(principal: Principal, id: string) {
    const p = this.pending.get(id);
    return p && pkey(p.principal) === pkey(principal) ? clone(p) : undefined;
  }
  async getPendingByStateHash(stateHash: string) {
    for (const p of this.pending.values()) if (p.stateHash === stateHash) return clone(p);
    return undefined;
  }
  async transitionPending(id: string, from: readonly string[], patch: { status: PendingRecord["status"]; nonceHash?: string | null; outcome?: string | null; sealed?: string }) {
    const p = this.pending.get(id);
    if (!p || !from.includes(p.status)) return false;
    this.pending.set(id, {
      ...p,
      status: patch.status,
      nonceHash: patch.nonceHash === undefined ? p.nonceHash : patch.nonceHash,
      outcome: patch.outcome === undefined ? p.outcome : patch.outcome,
      sealed: patch.sealed ?? p.sealed,
    });
    return true;
  }
  async countPendingSince(principal: Principal, since: number) {
    return [...this.pending.values()].filter((p) => pkey(p.principal) === pkey(principal) && p.createdAt >= since && (p.status === "created" || p.status === "started")).length;
  }
  async deletePendingFor(principal: Principal) {
    let n = 0;
    for (const [id, p] of this.pending) if (pkey(p.principal) === pkey(principal)) (this.pending.delete(id), (n += 1));
    return n;
  }
  async purgeExpiredPending(before: number, limit = Infinity) {
    let n = 0;
    for (const [id, p] of this.pending) if (n < limit && p.expiresAt <= before) (this.pending.delete(id), (n += 1));
    return n;
  }

  async getGrant(principal: Principal, appId: string) {
    return clone(this.grants.get(pk(principal, appId)));
  }
  async listGrants(principal: Principal) {
    return clone([...this.grants.values()].filter((g) => pkey(g.principal) === pkey(principal)));
  }
  private writtenByIsLive(record: Omit<GrantRecord, "version" | "leaseOwner" | "leaseExpires">): boolean {
    const p = this.pending.get(record.writtenBy);
    return !!p && p.status === "succeeded" && pkey(p.principal) === pkey(record.principal) && p.appId === record.appId;
  }
  async insertGrant(record: Omit<GrantRecord, "version" | "leaseOwner" | "leaseExpires">) {
    whole(record.expiresAt, record.createdAt, record.updatedAt);
    const key = pk(record.principal, record.appId);
    if (this.grants.has(key) || !this.writtenByIsLive(record)) return undefined;
    const grant: GrantRecord = { ...clone(record), version: 1, leaseOwner: null, leaseExpires: null };
    this.grants.set(key, grant);
    return clone(grant);
  }
  async casReplaceGrant(principal: Principal, appId: string, expect: { version: number; owner: string }, record: Omit<GrantRecord, "version" | "leaseOwner" | "leaseExpires">) {
    whole(record.expiresAt, record.createdAt, record.updatedAt);
    const key = pk(principal, appId);
    const g = this.grants.get(key);
    if (!g || g.version !== expect.version || g.leaseOwner !== expect.owner || !this.writtenByIsLive(record)) return false;
    this.grants.set(key, { ...clone(record), version: g.version + 1, leaseOwner: null, leaseExpires: null });
    return true;
  }
  async acquireLease(principal: Principal, appId: string, owner: string, now: number, ttlMs: number) {
    whole(now, ttlMs);
    const key = pk(principal, appId);
    const g = this.grants.get(key);
    if (!g) return undefined;
    if (g.leaseOwner !== null && (g.leaseExpires ?? 0) >= now && g.leaseOwner !== owner) return undefined;
    const next = { ...g, leaseOwner: owner, leaseExpires: now + ttlMs };
    this.grants.set(key, next);
    return clone(next);
  }
  async releaseLease(principal: Principal, appId: string, owner: string) {
    const key = pk(principal, appId);
    const g = this.grants.get(key);
    if (g && g.leaseOwner === owner) this.grants.set(key, { ...g, leaseOwner: null, leaseExpires: null });
  }
  async casUpdateGrant(principal: Principal, appId: string, expect: { version: number; owner: string }, patch: GrantPatch) {
    whole(patch.expiresAt, patch.updatedAt);
    const key = pk(principal, appId);
    const g = this.grants.get(key);
    if (!g || g.version !== expect.version || g.leaseOwner !== expect.owner) return false;
    this.grants.set(key, {
      ...g,
      sealed: patch.sealed ?? g.sealed,
      expiresAt: patch.expiresAt === undefined ? g.expiresAt : patch.expiresAt,
      scopes: patch.scopes ? [...patch.scopes] : g.scopes,
      version: g.version + 1,
      leaseOwner: null,
      leaseExpires: null,
      updatedAt: patch.updatedAt ?? Date.now(),
    });
    return true;
  }
  async casDeleteGrant(principal: Principal, appId: string, expect: { owner: string; version?: number }) {
    const key = pk(principal, appId);
    const g = this.grants.get(key);
    if (!g || g.leaseOwner !== expect.owner || (expect.version !== undefined && g.version !== expect.version)) return false;
    this.grants.delete(key);
    return true;
  }
  async expireGrant(principal: Principal, appId: string) {
    const key = pk(principal, appId);
    const g = this.grants.get(key);
    if (g) this.grants.set(key, { ...g, expiresAt: 0 });
  }
  async adminListGrants(after: string | undefined, limit: number) {
    const tuple = (k: string) => JSON.parse(k) as string[];
    const later = (a: string[], b: string[]) => {
      for (let i = 0; i < 3; i += 1) if (a[i] !== b[i]) return a[i]! > b[i]!;
      return false;
    };
    const cursor = after === undefined ? undefined : tuple(after);
    const keys = [...this.grants.keys()].sort((a, b) => (later(tuple(a), tuple(b)) ? 1 : -1)).filter((k) => !cursor || later(tuple(k), cursor));
    const page = keys.slice(0, limit);
    return { grants: clone(page.map((k) => this.grants.get(k)!)), next: keys.length > limit ? page[page.length - 1] : undefined };
  }

  async enqueueRevocation(record: RevocationRecord) {
    whole(record.nextAt, record.createdAt);
    if (this.revocations.has(record.id)) throw new Error("duplicate revocation id");
    this.revocations.set(record.id, clone(record));
  }
  private due(now: number) {
    return [...this.revocations.values()].filter((r) => r.nextAt <= now).sort((a, b) => a.nextAt - b.nextAt);
  }
  async dueRevocations(now: number, limit: number) {
    return clone(this.due(now).slice(0, limit));
  }
  async claimRevocations(now: number, limit: number, claimMs: number) {
    whole(now, claimMs);
    const rows = this.due(now).filter((r) => (this.claims.get(r.id) ?? -Infinity) < now).slice(0, limit);
    for (const r of rows) this.claims.set(r.id, now + claimMs);
    return clone(rows);
  }
  async rescheduleRevocation(id: string, attempts: number, nextAt: number) {
    whole(nextAt);
    const r = this.revocations.get(id);
    if (r) this.revocations.set(id, { ...r, attempts, nextAt });
    this.claims.delete(id);
  }
  async deleteRevocation(id: string) {
    this.revocations.delete(id);
    this.claims.delete(id);
  }
  async deleteRevocationsFor(principal: Principal) {
    let n = 0;
    for (const [id, r] of this.revocations) if (pkey(r.principal) === pkey(principal)) (this.revocations.delete(id), this.claims.delete(id), (n += 1));
    return n;
  }

  async insertApproval(record: ApprovalRecord) {
    whole(record.createdAt, record.expiresAt);
    if (this.approvals.has(record.id)) throw new Error("duplicate approval id");
    this.approvals.set(record.id, clone(record));
  }
  async getApproval(principal: Principal, id: string) {
    const a = this.approvals.get(id);
    return a && pkey(a.principal) === pkey(principal) ? clone(a) : undefined;
  }
  async transitionApproval(principal: Principal, id: string, from: readonly ApprovalStatus[], to: ApprovalStatus, now: number) {
    whole(now);
    const a = this.approvals.get(id);
    if (!a || pkey(a.principal) !== pkey(principal) || !from.includes(a.status) || a.expiresAt <= now) return false;
    this.approvals.set(id, { ...a, status: to });
    return true;
  }
  async countApprovalsSince(principal: Principal, since: number) {
    return [...this.approvals.values()].filter((a) => pkey(a.principal) === pkey(principal) && a.createdAt >= since).length;
  }
  async deleteApprovalsFor(principal: Principal) {
    let n = 0;
    for (const [id, a] of this.approvals) if (pkey(a.principal) === pkey(principal)) (this.approvals.delete(id), (n += 1));
    return n;
  }
  async purgeApprovals(before: number, limit = Infinity) {
    let n = 0;
    for (const [id, a] of this.approvals) if (n < limit && a.expiresAt <= before) (this.approvals.delete(id), (n += 1));
    return n;
  }

  private pc = (p: Principal, provider: string) => JSON.stringify([p.issuer, p.id, provider]);
  async getPersonalClient(principal: Principal, provider: string) {
    return clone(this.personal.get(this.pc(principal, provider)));
  }
  async putPersonalClient(record: PersonalClientRecord) {
    whole(record.createdAt, record.updatedAt);
    this.personal.set(this.pc(record.principal, record.provider), clone(record));
  }
  async updatePersonalClientSealed(principal: Principal, provider: string, expected: string, sealed: string) {
    const k = this.pc(principal, provider);
    const r = this.personal.get(k);
    if (!r || r.sealed !== expected) return false;
    this.personal.set(k, { ...r, sealed });
    return true;
  }
  async deletePersonalClient(principal: Principal, provider: string) {
    return this.personal.delete(this.pc(principal, provider));
  }
  async listPersonalClients(principal: Principal) {
    return clone([...this.personal.values()].filter((r) => pkey(r.principal) === pkey(principal)));
  }
  async deletePersonalClientsFor(principal: Principal) {
    let n = 0;
    for (const [k, r] of this.personal) if (pkey(r.principal) === pkey(principal)) (this.personal.delete(k), (n += 1));
    return n;
  }
  async adminListPersonalClients() {
    return clone([...this.personal.values()]);
  }

  async appendAudit(record: AuditRecord) {
    this.audit.push(clone(record));
  }
  async listAudit(principal: Principal, limit: number) {
    return clone(this.audit.filter((a) => pkey(a.principal) === pkey(principal)).slice(-limit));
  }
  async purgeAudit(before: number, limit = Infinity) {
    let n = 0;
    this.audit = this.audit.filter((a) => (a.at < before && n < limit ? (n += 1, false) : true));
    return n;
  }

  async bumpCounter(key: string, windowMs: number, now: number) {
    const c = this.counters.get(key);
    if (!c || c.start + c.windowMs <= now) {
      this.counters.set(key, { start: now, windowMs, count: 1 });
      return 1;
    }
    c.count += 1;
    return c.count;
  }
  async purgeCounters(now: number, limit = Infinity) {
    let n = 0;
    for (const [k, c] of this.counters) if (n < limit && c.start + c.windowMs <= now) (this.counters.delete(k), (n += 1));
    return n;
  }

  async stats(current: string): Promise<StoreStats> {
    const other = (rows: Iterable<{ sealed: string }>) => [...rows].filter((r) => keyId(r.sealed) !== current || r.sealed.startsWith("v1.")).length;
    const queued = [...this.revocations.values()];
    return {
      revocationsQueued: queued.length,
      oldestRevocationAt: queued.length ? Math.min(...queued.map((r) => r.createdAt)) : null,
      underOtherKey: { grants: other(this.grants.values()), clients: other(this.clients.values()), revocations: other(queued), pending: other(this.pending.values()), approvals: other(this.approvals.values()), personalClients: other(this.personal.values()) },
    };
  }
}
