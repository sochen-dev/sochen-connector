import { readdir, readFile } from "node:fs/promises";
import type postgres from "postgres";
import type { Principal } from "../types.js";
import type { ApprovalRecord, ApprovalStatus, PersonalClientRecord, AuditRecord, ClientRecord, GrantPatch, GrantRecord, PendingRecord, PendingStatus, RevocationRecord, Store, StoreStats } from "./types.js";

type Sql = postgres.Sql;
type Row = Record<string, any>;

/** Arbitrary constant: the advisory lock migrations take. */
const MIGRATION_LOCK = 5_839_201_177;
const MIGRATIONS_DIR = new URL("../../migrations/", import.meta.url);

const num = (v: unknown): number => Number(v);
const numOrNull = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));

function grantOf(r: Row): GrantRecord {
  return {
    principal: { issuer: r.principal_issuer, id: r.principal_id },
    appId: r.app_id,
    sealed: r.sealed,
    expiresAt: numOrNull(r.expires_at),
    scopes: r.scopes ?? [],
    clientKey: r.client_key,
    writtenBy: r.written_by,
    version: num(r.version),
    leaseOwner: r.lease_owner ?? null,
    leaseExpires: numOrNull(r.lease_expires),
    createdAt: num(r.created_at),
    updatedAt: num(r.updated_at),
  };
}

function pendingOf(r: Row): PendingRecord {
  return {
    id: r.id,
    principal: { issuer: r.principal_issuer, id: r.principal_id },
    appId: r.app_id,
    stateHash: r.state_hash,
    sealed: r.sealed,
    status: r.status,
    nonceHash: r.nonce_hash ?? null,
    outcome: r.outcome ?? null,
    createdAt: num(r.created_at),
    expiresAt: num(r.expires_at),
  };
}

const approvalOf = (r: Row): ApprovalRecord => ({
  id: r.id,
  principal: { issuer: r.principal_issuer, id: r.principal_id },
  appId: r.app_id,
  tool: r.tool,
  risk: r.risk,
  sealed: r.sealed,
  status: r.status,
  createdAt: num(r.created_at),
  expiresAt: num(r.expires_at),
});

const personalOf = (r: Row): PersonalClientRecord => ({
  principal: { issuer: r.principal_issuer, id: r.principal_id },
  provider: r.provider,
  sealed: r.sealed,
  fingerprint: r.fingerprint,
  createdAt: num(r.created_at),
  updatedAt: num(r.updated_at),
});

const clientOf = (r: Row): ClientRecord => ({ key: r.key, issuer: r.issuer, redirectUri: r.redirect_uri, sealed: r.sealed, createdAt: num(r.created_at) });

const revocationOf = (r: Row): RevocationRecord => ({
  id: r.id,
  principal: { issuer: r.principal_issuer, id: r.principal_id },
  appId: r.app_id,
  sealed: r.sealed,
  attempts: num(r.attempts),
  nextAt: num(r.next_at),
  createdAt: num(r.created_at),
});

export interface PostgresStoreOptions {
  /**
   * Whose clock decides when a lease has run out. "database" (default): Postgres's, so app servers
   * whose clocks differ agree. "caller": the `now` each call passes, for tests that fake time.
   */
  readonly clock?: "database" | "caller";
}

/**
 * Postgres through the `postgres` package. Run `migrate()` once at start-up. No method keeps a
 * transaction open across a network call: the refresh lease is a column, and every update is a
 * single compare-and-set statement.
 */
export class PostgresStore implements Store {
  private readonly dbClock: boolean;

  constructor(private readonly sql: Sql, options: PostgresStoreOptions = {}) {
    this.dbClock = (options.clock ?? "database") === "database";
  }

  /**
   * Applies the SQL files in `migrations/` that haven't run yet, in name order. Instances starting
   * at the same time take turns: the whole run is one transaction under an advisory lock.
   */
  async migrate(): Promise<void> {
    const names = (await readdir(MIGRATIONS_DIR)).filter((n) => n.endsWith(".sql")).sort();
    const texts = await Promise.all(names.map((n) => readFile(new URL(n, MIGRATIONS_DIR), "utf8")));
    await this.sql.begin(async (tx) => {
      await tx`select pg_advisory_xact_lock(${MIGRATION_LOCK})`;
      await tx`create table if not exists connector_migrations (name text primary key, applied_at bigint not null)`;
      for (const [i, name] of names.entries()) {
        const done = await tx`select 1 from connector_migrations where name = ${name}`;
        if (done.length > 0) continue;
        await tx.unsafe(texts[i]!);
        await tx`insert into connector_migrations (name, applied_at) values (${name}, ${Date.now()})`;
      }
    });
  }

  async getClient(key: string) {
    const [r] = await this.sql`select * from connector_clients where key = ${key}`;
    return r ? clientOf(r) : undefined;
  }
  async insertClient(c: ClientRecord) {
    await this.sql`insert into connector_clients (key, issuer, redirect_uri, sealed, created_at) values (${c.key}, ${c.issuer}, ${c.redirectUri}, ${c.sealed}, ${c.createdAt}) on conflict (key) do nothing`;
    return (await this.getClient(c.key))!;
  }
  async updateClientSealed(key: string, expected: string, sealed: string) {
    const r = await this.sql`update connector_clients set sealed = ${sealed} where key = ${key} and sealed = ${expected} returning key`;
    return r.length === 1;
  }
  async listClients() {
    return (await this.sql`select * from connector_clients`).map(clientOf);
  }

  async insertPending(p: PendingRecord) {
    await this.sql`insert into connector_pending (id, principal_issuer, principal_id, app_id, state_hash, sealed, status, nonce_hash, outcome, created_at, expires_at)
      values (${p.id}, ${p.principal.issuer}, ${p.principal.id}, ${p.appId}, ${p.stateHash}, ${p.sealed}, ${p.status}, ${p.nonceHash}, ${p.outcome}, ${p.createdAt}, ${p.expiresAt})`;
  }
  async getPending(id: string) {
    const [r] = await this.sql`select * from connector_pending where id = ${id}`;
    return r ? pendingOf(r) : undefined;
  }
  async getPendingFor(principal: Principal, id: string) {
    const [r] = await this.sql`select * from connector_pending where id = ${id} and principal_issuer = ${principal.issuer} and principal_id = ${principal.id}`;
    return r ? pendingOf(r) : undefined;
  }
  async getPendingByStateHash(stateHash: string) {
    const [r] = await this.sql`select * from connector_pending where state_hash = ${stateHash}`;
    return r ? pendingOf(r) : undefined;
  }
  async transitionPending(id: string, from: readonly PendingStatus[], patch: { status: PendingStatus; nonceHash?: string | null; outcome?: string | null; sealed?: string }) {
    const setNonce = patch.nonceHash !== undefined;
    const setOutcome = patch.outcome !== undefined;
    const r = await this.sql`update connector_pending set
        status = ${patch.status},
        nonce_hash = case when ${setNonce} then ${patch.nonceHash ?? null} else nonce_hash end,
        outcome = case when ${setOutcome} then ${patch.outcome ?? null} else outcome end,
        sealed = coalesce(${patch.sealed ?? null}, sealed)
      where id = ${id} and status = any(${this.sql.array([...from])}) returning id`;
    return r.length === 1;
  }
  async countPendingSince(principal: Principal, since: number) {
    const [r] = await this.sql`select count(*)::int as n from connector_pending where principal_issuer = ${principal.issuer} and principal_id = ${principal.id} and created_at >= ${since} and status in ('created', 'started')`;
    return num(r!.n);
  }
  async deletePendingFor(principal: Principal) {
    const r = await this.sql`delete from connector_pending where principal_issuer = ${principal.issuer} and principal_id = ${principal.id} returning id`;
    return r.length;
  }
  async purgeExpiredPending(before: number, limit?: number) {
    const r = await this.sql`delete from connector_pending where id in (select id from connector_pending where expires_at <= ${before} limit ${limit ?? null} for update skip locked)`;
    return r.count;
  }

  async getGrant(p: Principal, appId: string) {
    const [r] = await this.sql`select * from connector_grants where principal_issuer = ${p.issuer} and principal_id = ${p.id} and app_id = ${appId}`;
    return r ? grantOf(r) : undefined;
  }
  async listGrants(p: Principal) {
    return (await this.sql`select * from connector_grants where principal_issuer = ${p.issuer} and principal_id = ${p.id} order by app_id`).map(grantOf);
  }
  async insertGrant(g: Omit<GrantRecord, "version" | "leaseOwner" | "leaseExpires">) {
    const [r] = await this.sql`insert into connector_grants (principal_issuer, principal_id, app_id, sealed, expires_at, scopes, client_key, written_by, version, created_at, updated_at)
      select ${g.principal.issuer}::text, ${g.principal.id}::text, ${g.appId}::text, ${g.sealed}::text, ${g.expiresAt}::bigint, ${this.sql.array([...g.scopes])}::text[], ${g.clientKey}::text, ${g.writtenBy}::text, 1, ${g.createdAt}::bigint, ${g.updatedAt}::bigint
      where exists (select 1 from connector_pending where id = ${g.writtenBy} and status = 'succeeded' and principal_issuer = ${g.principal.issuer} and principal_id = ${g.principal.id} and app_id = ${g.appId})
      on conflict (principal_issuer, principal_id, app_id) do nothing
      returning *`;
    return r ? grantOf(r) : undefined;
  }
  async casReplaceGrant(p: Principal, appId: string, expect: { version: number; owner: string }, g: Omit<GrantRecord, "version" | "leaseOwner" | "leaseExpires">) {
    const r = await this.sql`update connector_grants set
        sealed = ${g.sealed}, expires_at = ${g.expiresAt}, scopes = ${this.sql.array([...g.scopes])}, client_key = ${g.clientKey}, written_by = ${g.writtenBy},
        version = version + 1, lease_owner = null, lease_expires = null, created_at = ${g.createdAt}, updated_at = ${g.updatedAt}
      where principal_issuer = ${p.issuer} and principal_id = ${p.id} and app_id = ${appId} and version = ${expect.version} and lease_owner = ${expect.owner}
        and exists (select 1 from connector_pending where id = ${g.writtenBy} and status = 'succeeded' and principal_issuer = ${p.issuer} and principal_id = ${p.id} and app_id = ${appId})
      returning version`;
    return r.length === 1;
  }
  async acquireLease(p: Principal, appId: string, owner: string, now: number, ttlMs: number) {
    const at = this.dbClock ? this.sql`(extract(epoch from clock_timestamp()) * 1000)::bigint` : this.sql`${now}::bigint`;
    const [r] = await this.sql`update connector_grants set lease_owner = ${owner}, lease_expires = ${at} + ${ttlMs}::bigint
      where principal_issuer = ${p.issuer} and principal_id = ${p.id} and app_id = ${appId}
        and (lease_owner is null or lease_expires < ${at} or lease_owner = ${owner})
      returning *`;
    return r ? grantOf(r) : undefined;
  }
  async releaseLease(p: Principal, appId: string, owner: string) {
    await this.sql`update connector_grants set lease_owner = null, lease_expires = null
      where principal_issuer = ${p.issuer} and principal_id = ${p.id} and app_id = ${appId} and lease_owner = ${owner}`;
  }
  async casUpdateGrant(p: Principal, appId: string, expect: { version: number; owner: string }, patch: GrantPatch) {
    const setExpiry = patch.expiresAt !== undefined;
    const r = await this.sql`update connector_grants set
        sealed = coalesce(${patch.sealed ?? null}, sealed),
        expires_at = case when ${setExpiry} then ${patch.expiresAt ?? null}::bigint else expires_at end,
        scopes = coalesce(${patch.scopes ? this.sql.array([...patch.scopes]) : null}, scopes),
        version = version + 1, lease_owner = null, lease_expires = null, updated_at = ${patch.updatedAt ?? Date.now()}
      where principal_issuer = ${p.issuer} and principal_id = ${p.id} and app_id = ${appId} and version = ${expect.version} and lease_owner = ${expect.owner}
      returning version`;
    return r.length === 1;
  }
  async casDeleteGrant(p: Principal, appId: string, expect: { owner: string; version?: number }) {
    const r = await this.sql`delete from connector_grants
      where principal_issuer = ${p.issuer} and principal_id = ${p.id} and app_id = ${appId} and lease_owner = ${expect.owner}
        and (${expect.version ?? null}::int is null or version = ${expect.version ?? null}::int)
      returning app_id`;
    return r.length === 1;
  }
  async expireGrant(p: Principal, appId: string) {
    await this.sql`update connector_grants set expires_at = 0 where principal_issuer = ${p.issuer} and principal_id = ${p.id} and app_id = ${appId}`;
  }
  async adminListGrants(after: string | undefined, limit: number) {
    // Keyset paging on the primary key itself, so the order and the cursor can never disagree.
    const [ci, cp, ca] = after === undefined ? [null, null, null] : (JSON.parse(after) as string[]);
    const rows = await this.sql`select * from connector_grants
      where (${after === undefined} or (principal_issuer, principal_id, app_id) > (${ci}::text, ${cp}::text, ${ca}::text))
      order by principal_issuer, principal_id, app_id limit ${limit + 1}`;
    const grants = rows.slice(0, limit).map(grantOf);
    const last = grants[grants.length - 1];
    return { grants, next: rows.length > limit && last ? JSON.stringify([last.principal.issuer, last.principal.id, last.appId]) : undefined };
  }

  async enqueueRevocation(r: RevocationRecord) {
    await this.sql`insert into connector_revocations (id, principal_issuer, principal_id, app_id, sealed, attempts, next_at, created_at)
      values (${r.id}, ${r.principal.issuer}, ${r.principal.id}, ${r.appId}, ${r.sealed}, ${r.attempts}, ${r.nextAt}, ${r.createdAt})`;
  }
  async dueRevocations(now: number, limit: number) {
    return (await this.sql`select * from connector_revocations where next_at <= ${now} order by next_at limit ${limit}`).map(revocationOf);
  }
  async claimRevocations(now: number, limit: number, claimMs: number) {
    const rows = await this.sql`update connector_revocations set claimed_until = ${now + claimMs}
      where id in (select id from connector_revocations where next_at <= ${now} and (claimed_until is null or claimed_until < ${now}) order by next_at limit ${limit} for update skip locked)
      returning *`;
    return rows.map(revocationOf).sort((a, b) => a.nextAt - b.nextAt);
  }
  async rescheduleRevocation(id: string, attempts: number, nextAt: number) {
    await this.sql`update connector_revocations set attempts = ${attempts}, next_at = ${nextAt}, claimed_until = null where id = ${id}`;
  }
  async deleteRevocation(id: string) {
    await this.sql`delete from connector_revocations where id = ${id}`;
  }
  async deleteRevocationsFor(p: Principal) {
    const r = await this.sql`delete from connector_revocations where principal_issuer = ${p.issuer} and principal_id = ${p.id} returning id`;
    return r.length;
  }

  async insertApproval(a: ApprovalRecord) {
    await this.sql`insert into connector_approvals (id, principal_issuer, principal_id, app_id, tool, risk, sealed, status, created_at, expires_at)
      values (${a.id}, ${a.principal.issuer}, ${a.principal.id}, ${a.appId}, ${a.tool}, ${a.risk}, ${a.sealed}, ${a.status}, ${a.createdAt}, ${a.expiresAt})`;
  }
  async getApproval(p: Principal, id: string) {
    const [r] = await this.sql`select * from connector_approvals where id = ${id} and principal_issuer = ${p.issuer} and principal_id = ${p.id}`;
    return r ? approvalOf(r) : undefined;
  }
  async transitionApproval(p: Principal, id: string, from: readonly ApprovalStatus[], to: ApprovalStatus, now: number) {
    const r = await this.sql`update connector_approvals set status = ${to}
      where id = ${id} and principal_issuer = ${p.issuer} and principal_id = ${p.id} and status = any(${this.sql.array([...from])}) and expires_at > ${now} returning id`;
    return r.length === 1;
  }
  async countApprovalsSince(p: Principal, since: number) {
    const [r] = await this.sql`select count(*)::int as n from connector_approvals where principal_issuer = ${p.issuer} and principal_id = ${p.id} and created_at >= ${since}`;
    return num(r!.n);
  }
  async deleteApprovalsFor(p: Principal) {
    const r = await this.sql`delete from connector_approvals where principal_issuer = ${p.issuer} and principal_id = ${p.id} returning id`;
    return r.length;
  }
  async purgeApprovals(before: number, limit?: number) {
    const r = await this.sql`delete from connector_approvals where id in (select id from connector_approvals where expires_at <= ${before} limit ${limit ?? null} for update skip locked)`;
    return r.count;
  }

  async getPersonalClient(p: Principal, provider: string) {
    const [r] = await this.sql`select * from connector_personal_clients where principal_issuer = ${p.issuer} and principal_id = ${p.id} and provider = ${provider}`;
    return r ? personalOf(r) : undefined;
  }
  async putPersonalClient(c: PersonalClientRecord) {
    await this.sql`insert into connector_personal_clients (principal_issuer, principal_id, provider, sealed, fingerprint, created_at, updated_at)
      values (${c.principal.issuer}, ${c.principal.id}, ${c.provider}, ${c.sealed}, ${c.fingerprint}, ${c.createdAt}, ${c.updatedAt})
      on conflict (principal_issuer, principal_id, provider) do update set sealed = excluded.sealed, fingerprint = excluded.fingerprint, updated_at = excluded.updated_at`;
  }
  async updatePersonalClientSealed(p: Principal, provider: string, expected: string, sealed: string) {
    const r = await this.sql`update connector_personal_clients set sealed = ${sealed}
      where principal_issuer = ${p.issuer} and principal_id = ${p.id} and provider = ${provider} and sealed = ${expected} returning provider`;
    return r.length === 1;
  }
  async deletePersonalClient(p: Principal, provider: string) {
    const r = await this.sql`delete from connector_personal_clients where principal_issuer = ${p.issuer} and principal_id = ${p.id} and provider = ${provider} returning provider`;
    return r.length === 1;
  }
  async listPersonalClients(p: Principal) {
    return (await this.sql`select * from connector_personal_clients where principal_issuer = ${p.issuer} and principal_id = ${p.id} order by provider`).map(personalOf);
  }
  async deletePersonalClientsFor(p: Principal) {
    const r = await this.sql`delete from connector_personal_clients where principal_issuer = ${p.issuer} and principal_id = ${p.id} returning provider`;
    return r.length;
  }
  async adminListPersonalClients() {
    return (await this.sql`select * from connector_personal_clients`).map(personalOf);
  }

  async appendAudit(a: AuditRecord) {
    await this.sql`insert into connector_audit (id, at, principal_issuer, principal_id, type, app_id, tool, risk, decision, code)
      values (${a.id}, ${a.at}, ${a.principal.issuer}, ${a.principal.id}, ${a.type}, ${a.appId ?? null}, ${a.tool ?? null}, ${a.risk ?? null}, ${a.decision ?? null}, ${a.code ?? null})`;
  }
  async listAudit(p: Principal, limit: number) {
    const rows = await this.sql`select * from (select * from connector_audit where principal_issuer = ${p.issuer} and principal_id = ${p.id} order by at desc, id desc limit ${limit}) t order by at, id`;
    return rows.map((r): AuditRecord => ({
      id: r.id,
      at: num(r.at),
      principal: { issuer: r.principal_issuer, id: r.principal_id },
      type: r.type,
      ...(r.app_id ? { appId: r.app_id } : {}),
      ...(r.tool ? { tool: r.tool } : {}),
      ...(r.risk ? { risk: r.risk } : {}),
      ...(r.decision ? { decision: r.decision } : {}),
      ...(r.code ? { code: r.code } : {}),
    }));
  }
  async purgeAudit(before: number, limit?: number) {
    const r = await this.sql`delete from connector_audit where id in (select id from connector_audit where at < ${before} limit ${limit ?? null} for update skip locked)`;
    return r.count;
  }

  async bumpCounter(key: string, windowMs: number, now: number) {
    const [r] = await this.sql`insert into connector_counters (key, window_start, window_ms, count) values (${key}, ${now}, ${windowMs}, 1)
      on conflict (key) do update set
        count = case when connector_counters.window_start + connector_counters.window_ms <= ${now} then 1 else connector_counters.count + 1 end,
        window_start = case when connector_counters.window_start + connector_counters.window_ms <= ${now} then ${now} else connector_counters.window_start end,
        window_ms = case when connector_counters.window_start + connector_counters.window_ms <= ${now} then ${windowMs} else connector_counters.window_ms end
      returning count`;
    return num(r!.count);
  }
  async purgeCounters(now: number, limit?: number) {
    const r = await this.sql`delete from connector_counters where key in (select key from connector_counters where window_start + window_ms <= ${now} limit ${limit ?? null} for update skip locked)`;
    return r.count;
  }

  async stats(keyId: string): Promise<StoreStats> {
    const [r] = await this.sql`select
        (select count(*) from connector_revocations) as queued,
        (select min(created_at) from connector_revocations) as oldest,
        (select count(*) from connector_grants where (split_part(sealed, '.', 2) <> ${keyId} or sealed like 'v1.%')) as grants,
        (select count(*) from connector_clients where (split_part(sealed, '.', 2) <> ${keyId} or sealed like 'v1.%')) as clients,
        (select count(*) from connector_revocations where (split_part(sealed, '.', 2) <> ${keyId} or sealed like 'v1.%')) as revocations,
        (select count(*) from connector_pending where (split_part(sealed, '.', 2) <> ${keyId} or sealed like 'v1.%')) as pending,
        (select count(*) from connector_approvals where (split_part(sealed, '.', 2) <> ${keyId} or sealed like 'v1.%')) as approvals,
        (select count(*) from connector_personal_clients where (split_part(sealed, '.', 2) <> ${keyId} or sealed like 'v1.%')) as personal`;
    return { revocationsQueued: num(r!.queued), oldestRevocationAt: numOrNull(r!.oldest), underOtherKey: { grants: num(r!.grants), clients: num(r!.clients), revocations: num(r!.revocations), pending: num(r!.pending), approvals: num(r!.approvals), personalClients: num(r!.personal) } };
  }
}
