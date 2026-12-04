import type { Principal } from "../types.js";
import type { AuditRecord, ClientRecord, GrantPatch, GrantRecord, PendingRecord, RevocationRecord, Store } from "./types.js";

const pk = (p: Principal, appId: string) => JSON.stringify([p.issuer, p.id, appId]);
const pkey = (p: Principal) => JSON.stringify([p.issuer, p.id]);
const clone = <T>(v: T): T => structuredClone(v);

/** For tests and local work. Single process only. */
export class MemoryStore implements Store {
  private clients = new Map<string, ClientRecord>();
  private pending = new Map<string, PendingRecord>();
  private grants = new Map<string, GrantRecord>();
  private revocations = new Map<string, RevocationRecord>();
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
    if (this.pending.has(record.id)) throw new Error("duplicate pending id");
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
  async transitionPending(id: string, from: readonly string[], patch: { status: PendingRecord["status"]; nonceHash?: string | null; outcome?: string | null; sealed?: string }, expectNonceHash?: string | null) {
    const p = this.pending.get(id);
    if (!p || !from.includes(p.status)) return false;
    if (expectNonceHash !== undefined && p.nonceHash !== expectNonceHash) return false;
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
  async purgeExpiredPending(now: number) {
    let n = 0;
    for (const [id, p] of this.pending) if (p.expiresAt <= now) (this.pending.delete(id), (n += 1));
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
    const key = pk(record.principal, record.appId);
    if (this.grants.has(key) || !this.writtenByIsLive(record)) return undefined;
    const grant: GrantRecord = { ...clone(record), version: 1, leaseOwner: null, leaseExpires: null };
    this.grants.set(key, grant);
    return clone(grant);
  }
  async casReplaceGrant(principal: Principal, appId: string, expect: { version: number; owner: string }, record: Omit<GrantRecord, "version" | "leaseOwner" | "leaseExpires">) {
    const key = pk(principal, appId);
    const g = this.grants.get(key);
    if (!g || g.version !== expect.version || g.leaseOwner !== expect.owner || !this.writtenByIsLive(record)) return false;
    this.grants.set(key, { ...clone(record), version: g.version + 1, leaseOwner: null, leaseExpires: null });
    return true;
  }
  async acquireLease(principal: Principal, appId: string, owner: string, now: number, ttlMs: number) {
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
      updatedAt: Date.now(),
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
    const keys = [...this.grants.keys()].sort().filter((k) => after === undefined || k > after);
    const page = keys.slice(0, limit);
    return { grants: clone(page.map((k) => this.grants.get(k)!)), next: keys.length > limit ? page[page.length - 1] : undefined };
  }

  async enqueueRevocation(record: RevocationRecord) {
    this.revocations.set(record.id, clone(record));
  }
  async dueRevocations(now: number, limit: number) {
    return clone([...this.revocations.values()].filter((r) => r.nextAt <= now).slice(0, limit));
  }
  async rescheduleRevocation(id: string, attempts: number, nextAt: number) {
    const r = this.revocations.get(id);
    if (r) this.revocations.set(id, { ...r, attempts, nextAt });
  }
  async deleteRevocation(id: string) {
    this.revocations.delete(id);
  }
  async deleteRevocationsFor(principal: Principal) {
    let n = 0;
    for (const [id, r] of this.revocations) if (pkey(r.principal) === pkey(principal)) (this.revocations.delete(id), (n += 1));
    return n;
  }

  async appendAudit(record: AuditRecord) {
    this.audit.push(clone(record));
  }
  async listAudit(principal: Principal, limit: number) {
    return clone(this.audit.filter((a) => pkey(a.principal) === pkey(principal)).slice(-limit));
  }
  async purgeAudit(before: number) {
    const keep = this.audit.filter((a) => a.at >= before);
    const n = this.audit.length - keep.length;
    this.audit = keep;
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
  async purgeCounters(now: number) {
    let n = 0;
    for (const [k, c] of this.counters) if (c.start + c.windowMs <= now) (this.counters.delete(k), (n += 1));
    return n;
  }
}
