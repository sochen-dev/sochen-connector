import { afterAll, describe, expect, it } from "vitest";
import { MemoryStore } from "../src/store/memory.js";
import type { GrantRecord, PendingRecord, Store } from "../src/store/types.js";
import type { Principal } from "../src/types.js";
import { makePglite } from "./helpers/pglite.js";

const alice: Principal = { issuer: "idp", id: "alice" };
const bob: Principal = { issuer: "idp", id: "bob" };
// Same id under another issuer is a different person.
const aliceElsewhere: Principal = { issuer: "other-idp", id: "alice" };

const grant = (p: Principal, appId = "notion", sealed = "sealed-1"): Omit<GrantRecord, "version" | "leaseOwner" | "leaseExpires"> => ({
  principal: p, appId, sealed, expiresAt: 1000, scopes: ["a"], clientKey: "ck", writtenBy: "pend", createdAt: 1, updatedAt: 1,
});
const pending = (p: Principal, id: string): PendingRecord => ({
  id, principal: p, appId: "notion", stateHash: `hash-${id}`, sealed: "s", status: "created", nonceHash: null, outcome: null, createdAt: 10, expiresAt: 10_000,
});

let seq = 0;
/** A finished sign-in plus the grant it wrote, the only way a grant can be stored. */
async function put(s: Store, p: Principal, appId = "notion", sealed = "sealed-1") {
  const writtenBy = `pend-${(seq += 1)}`;
  await s.insertPending({ ...pending(p, writtenBy), appId, status: "succeeded" });
  return s.insertGrant({ ...grant(p, appId, sealed), writtenBy });
}

function contract(name: string, make: () => Promise<{ store: Store; close?: () => Promise<void> }>) {
  describe(name, () => {
    let ctx: Awaited<ReturnType<typeof make>>;
    const ready = make().then((c) => (ctx = c));
    afterAll(async () => {
      await ready;
      await ctx.close?.();
    });

    it("keys every read and write by (issuer, id): no one sees another principal's data", async () => {
      await ready;
      const s = ctx.store;
      await put(s, alice, "notion", "alice-notion");
      await put(s, bob, "notion", "bob-notion");
      await put(s, aliceElsewhere, "notion", "elsewhere-notion");
      expect((await s.getGrant(alice, "notion"))!.sealed).toBe("alice-notion");
      expect((await s.getGrant(bob, "notion"))!.sealed).toBe("bob-notion");
      expect((await s.getGrant(aliceElsewhere, "notion"))!.sealed).toBe("elsewhere-notion");
      expect((await s.listGrants(alice)).map((g) => g.sealed)).toEqual(["alice-notion"]);
      expect(await s.getGrant({ issuer: "idp", id: "carol" }, "notion")).toBeUndefined();

      await s.insertPending(pending(alice, "p-alice"));
      expect(await s.getPendingFor(bob, "p-alice")).toBeUndefined();
      expect(await s.getPendingFor(aliceElsewhere, "p-alice")).toBeUndefined();
      expect((await s.getPendingFor(alice, "p-alice"))!.id).toBe("p-alice");
      expect(await s.countPendingSince(bob, 0)).toBe(0);

      for (const [p, n] of [[alice, "a"], [bob, "b"]] as const) {
        await s.appendAudit({ id: `au-${n}`, at: 5, principal: p, type: "signin_started", appId: "notion" });
      }
      expect((await s.listAudit(alice, 10)).map((a) => a.id)).toEqual(["au-a"]);
      expect((await s.listAudit(bob, 10)).map((a) => a.id)).toEqual(["au-b"]);

      await s.enqueueRevocation({ id: "r1", principal: alice, appId: "notion", sealed: "x", attempts: 0, nextAt: 0, createdAt: 0 });
      expect(await s.deleteRevocationsFor(bob)).toBe(0);
      expect(await s.deleteRevocationsFor(alice)).toBe(1);

      // Deleting one person's pending sign-ins touches no one else's.
      await s.insertPending(pending(bob, "p-bob"));
      expect(await s.deletePendingFor(alice)).toBe(2); // p-alice, and the sign-in that wrote her grant
      expect(await s.getPending("p-bob")).toBeDefined();
    });

    it("grant updates are compare-and-set under a lease; a stale holder loses", async () => {
      await ready;
      const s = ctx.store;
      const p: Principal = { issuer: "idp", id: "cas" };
      const g = (await put(s, p))!;
      expect(g.version).toBe(1);
      const a = await s.acquireLease(p, "notion", "A", 1000, 15_000);
      expect(a?.leaseOwner).toBe("A");
      expect(await s.acquireLease(p, "notion", "B", 1001, 15_000)).toBeUndefined(); // held
      expect(await s.casUpdateGrant(p, "notion", { version: 1, owner: "B" }, { sealed: "b" })).toBe(false);
      expect(await s.acquireLease(p, "notion", "B", 1000 + 15_001, 15_000)).toBeDefined(); // A's lease expired
      expect(await s.casUpdateGrant(p, "notion", { version: 1, owner: "A" }, { sealed: "a" })).toBe(false); // A lost it
      expect(await s.casUpdateGrant(p, "notion", { version: 1, owner: "B" }, { sealed: "b", expiresAt: 5 })).toBe(true);
      const after = (await s.getGrant(p, "notion"))!;
      expect([after.sealed, after.version, after.leaseOwner, after.expiresAt]).toEqual(["b", 2, null, 5]);
      // A new sign-in replaces the grant under the lease and bumps the version, so an old refresher can't write back.
      await s.acquireLease(p, "notion", "C", 20_000, 15_000);
      const w = `pend-${(seq += 1)}`;
      await s.insertPending({ ...pending(p, w), status: "succeeded" });
      expect(await s.casReplaceGrant(p, "notion", { version: 2, owner: "other" }, { ...grant(p, "notion", "x"), writtenBy: w })).toBe(false);
      expect(await s.casReplaceGrant(p, "notion", { version: 2, owner: "C" }, { ...grant(p, "notion", "fresh"), writtenBy: w })).toBe(true);
      expect((await s.getGrant(p, "notion"))!.version).toBe(3);
      expect(await s.casUpdateGrant(p, "notion", { version: 2, owner: "C" }, { sealed: "stale" })).toBe(false);
      expect((await s.getGrant(p, "notion"))!.sealed).toBe("fresh");
      // Delete needs the lease.
      expect(await s.casDeleteGrant(p, "notion", { owner: "C" })).toBe(false);
      await s.acquireLease(p, "notion", "D", 30_000, 15_000);
      expect(await s.casDeleteGrant(p, "notion", { owner: "D", version: 99 })).toBe(false);
      expect(await s.casDeleteGrant(p, "notion", { owner: "D", version: 3 })).toBe(true);
      expect(await s.getGrant(p, "notion")).toBeUndefined();
    });

    it("a grant is only inserted once, and only for a sign-in that is still there and succeeded", async () => {
      await ready;
      const s = ctx.store;
      const p: Principal = { issuer: "idp", id: "once" };
      expect(await put(s, p, "notion", "first")).toBeDefined();
      expect(await put(s, p, "notion", "second")).toBeUndefined(); // never an upsert
      expect((await s.getGrant(p, "notion"))!.sealed).toBe("first");
      // A sign-in that was purged (account deleted) or never finished can't write a grant.
      const q: Principal = { issuer: "idp", id: "gone" };
      await s.insertPending({ ...pending(q, "completing-one"), status: "completing" });
      expect(await s.insertGrant({ ...grant(q), writtenBy: "completing-one" })).toBeUndefined();
      expect(await s.insertGrant({ ...grant(q), writtenBy: "never-existed" })).toBeUndefined();
      expect(await s.getGrant(q, "notion")).toBeUndefined();
      // Replacing needs a live sign-in too.
      await s.acquireLease(p, "notion", "L", 1000, 15_000);
      const v = (await s.getGrant(p, "notion"))!.version;
      expect(await s.casReplaceGrant(p, "notion", { version: v, owner: "L" }, { ...grant(p, "notion", "x"), writtenBy: "never-existed" })).toBe(false);
      expect((await s.getGrant(p, "notion"))!.sealed).toBe("first");
    });

    it("counts only open sign-ins toward the open limit", async () => {
      await ready;
      const s = ctx.store;
      const p: Principal = { issuer: "idp", id: "counting" };
      for (const [id, status] of [["c1", "created"], ["c2", "started"], ["c3", "completing"], ["c4", "succeeded"], ["c5", "failed"]] as const) {
        await s.insertPending({ ...pending(p, id), status });
      }
      expect(await s.countPendingSince(p, 0)).toBe(2);
    });

    it("pending transitions are atomic and state is looked up by hash", async () => {
      await ready;
      const s = ctx.store;
      await s.insertPending(pending(alice, "t1"));
      expect((await s.getPendingByStateHash("hash-t1"))!.id).toBe("t1");
      expect(await s.getPendingByStateHash("nope")).toBeUndefined();
      expect(await s.transitionPending("t1", ["started"], { status: "completing" })).toBe(false);
      expect(await s.transitionPending("t1", ["created"], { status: "started", nonceHash: "n" })).toBe(true);
      expect(await s.transitionPending("t1", ["created"], { status: "started", nonceHash: "m" })).toBe(false);
      const [first, second] = await Promise.all([s.transitionPending("t1", ["started"], { status: "completing" }), s.transitionPending("t1", ["started"], { status: "completing" })]);
      expect([first, second].filter(Boolean)).toHaveLength(1);
      const t = (await s.getPending("t1"))!;
      expect([t.status, t.nonceHash]).toEqual(["completing", "n"]);
      expect(await s.purgeExpiredPending(20_000)).toBeGreaterThanOrEqual(1);
    });

    it("counters, clients and the append-only audit", async () => {
      await ready;
      const s = ctx.store;
      expect(await s.bumpCounter("k", 1000, 0)).toBe(1);
      expect(await s.bumpCounter("k", 1000, 500)).toBe(2);
      expect(await s.bumpCounter("k", 1000, 1500)).toBe(1);
      // Finished windows are deleted; running ones are kept.
      await s.bumpCounter("long", 100_000, 1500);
      expect(await s.purgeCounters(2600)).toBe(1);
      expect(await s.bumpCounter("long", 100_000, 2700)).toBe(2);
      const c = { key: "c1", issuer: "i", redirectUri: "r", sealed: "one", createdAt: 1 };
      expect((await s.insertClient(c)).sealed).toBe("one");
      expect((await s.insertClient({ ...c, sealed: "two" })).sealed).toBe("one"); // first writer wins
      expect(await s.updateClientSealed("c1", "wrong", "three")).toBe(false);
      expect(await s.updateClientSealed("c1", "one", "three")).toBe(true);
      await s.appendAudit({ id: "old", at: 1, principal: alice, type: "delete" });
      await s.appendAudit({ id: "new", at: 9_999_999, principal: alice, type: "delete" });
      expect(await s.purgeAudit(100)).toBeGreaterThanOrEqual(1);
      expect((await s.listAudit(alice, 100)).map((a) => a.id)).not.toContain("old");
    });

    it("pages through every grant exactly once, whatever the page size", async () => {
      await ready;
      const s = ctx.store;
      // Same issuer, so the order is decided by the ids: 5 people, 2 apps for one of them.
      const owners = ["pg1", "pg2", "pg3", "pg4", "pg5"].map((id): Principal => ({ issuer: "paging", id }));
      for (const o of owners) await put(s, o, "notion");
      await put(s, owners[2]!, "todoist");
      for (const size of [1, 2, 4, 100]) {
        const seen: string[] = [];
        let after: string | undefined;
        let pages = 0;
        do {
          const page = await s.adminListGrants(after, size);
          seen.push(...page.grants.filter((g) => g.principal.issuer === "paging").map((g) => `${g.principal.id}/${g.appId}`));
          after = page.next;
          pages += 1;
        } while (after && pages < 200);
        expect([...seen].sort(), `page size ${size}`).toEqual(["pg1/notion", "pg2/notion", "pg3/notion", "pg3/todoist", "pg4/notion", "pg5/notion"]);
      }
    });

    it("refuses times that are not whole numbers (Postgres would too)", async () => {
      await ready;
      const s = ctx.store;
      const p: Principal = { issuer: "idp", id: "bigint" };
      await put(s, p);
      await s.acquireLease(p, "notion", "L", 1000, 15_000);
      await expect(s.casUpdateGrant(p, "notion", { version: 1, owner: "L" }, { expiresAt: 1_700_003_600_000.4 })).rejects.toThrow();
      await expect(s.casUpdateGrant(p, "notion", { version: 1, owner: "L" }, { expiresAt: 1e19 })).rejects.toThrow();
      expect((await s.getGrant(p, "notion"))!.version).toBe(1); // nothing was written
    });

    it("a state hash is unique", async () => {
      await ready;
      const s = ctx.store;
      await s.insertPending(pending(alice, "dup-1"));
      await expect(s.insertPending({ ...pending(bob, "dup-2"), stateHash: "hash-dup-1" })).rejects.toThrow();
    });

    it("claims revocations: oldest first, never twice at once, and a reschedule or delete ends the claim", async () => {
      await ready;
      const s = ctx.store;
      const p: Principal = { issuer: "idp", id: "claims" };
      for (const [id, nextAt] of [["cl-late", 300], ["cl-early", 100], ["cl-mid", 200], ["cl-future", 9_999_999]] as const) {
        await s.enqueueRevocation({ id, principal: p, appId: "notion", sealed: "x", attempts: 1, nextAt, createdAt: nextAt });
      }
      expect((await s.dueRevocations(500, 10)).map((r) => r.id).filter((id) => id.startsWith("cl-"))).toEqual(["cl-early", "cl-mid", "cl-late"]);
      const [first, second] = await Promise.all([s.claimRevocations(500, 2, 60_000), s.claimRevocations(500, 10, 60_000)]);
      const got = [...first, ...second].map((r) => r.id).filter((id) => id.startsWith("cl-"));
      expect(got.sort()).toEqual(["cl-early", "cl-late", "cl-mid"]); // each row went to exactly one caller
      expect((await s.claimRevocations(500, 10, 60_000)).filter((r) => r.id.startsWith("cl-"))).toEqual([]);
      expect((await s.claimRevocations(500 + 60_001, 10, 60_000)).map((r) => r.id).filter((id) => id.startsWith("cl-")).sort()).toEqual(["cl-early", "cl-late", "cl-mid"]); // claims run out
      await s.rescheduleRevocation("cl-early", 2, 400);
      expect((await s.claimRevocations(500, 10, 60_000)).map((r) => r.id)).toContain("cl-early");
      await s.deleteRevocation("cl-early");
      expect(await s.deleteRevocationsFor(p)).toBe(3);
    });

    it("purges in batches up to a limit", async () => {
      await ready;
      const s = ctx.store;
      const p: Principal = { issuer: "idp", id: "batches" };
      await s.purgeExpiredPending(6_999_999); // what earlier cases left behind
      await s.purgeCounters(6_999_999);
      for (let i = 0; i < 5; i += 1) {
        await s.appendAudit({ id: `batch-a${i}`, at: 7_000_000 + i, principal: p, type: "delete" });
        await s.insertPending({ ...pending(p, `batch-p${i}`), expiresAt: 7_000_000 + i });
        await s.bumpCounter(`batch-c${i}`, 1000, 7_000_000 + i);
      }
      expect(await s.purgeAudit(7_000_100, 2)).toBe(2);
      expect(await s.purgeAudit(7_000_100, 2)).toBe(2);
      expect(await s.purgeAudit(7_000_100, 2)).toBe(1);
      expect(await s.purgeAudit(7_000_100, 2)).toBe(0);
      expect(await s.purgeExpiredPending(7_000_100, 3)).toBe(3);
      expect(await s.purgeExpiredPending(7_000_100, 3)).toBe(2);
      expect(await s.purgeCounters(7_001_100, 4)).toBe(4);
      expect(await s.purgeCounters(7_001_100, 4)).toBe(1);
    });

    it("keeps approvals and personal clients per principal, and approvals move once", async () => {
      await ready;
      const s = ctx.store;
      const a = { id: "ap-1", principal: alice, appId: "gmail", tool: "send_message", risk: "message" as const, sealed: "sealed", status: "pending" as const, createdAt: 10, expiresAt: 1_000 };
      await s.insertApproval(a);
      expect(await s.getApproval(bob, "ap-1")).toBeUndefined();
      expect(await s.getApproval(aliceElsewhere, "ap-1")).toBeUndefined();
      expect((await s.getApproval(alice, "ap-1"))!.status).toBe("pending");
      // Only the person it belongs to can decide it, and only while it hasn't expired.
      expect(await s.transitionApproval(bob, "ap-1", ["pending"], "approved", 20)).toBe(false);
      expect(await s.transitionApproval(alice, "ap-1", ["pending"], "approved", 2_000)).toBe(false);
      expect(await s.transitionApproval(alice, "ap-1", ["pending"], "approved", 20)).toBe(true);
      expect(await s.transitionApproval(alice, "ap-1", ["pending"], "denied", 20)).toBe(false);
      expect(await s.transitionApproval(alice, "ap-1", ["approved"], "used", 20)).toBe(true);
      expect(await s.transitionApproval(alice, "ap-1", ["approved"], "used", 20)).toBe(false);
      expect(await s.countApprovalsSince(alice, 0)).toBeGreaterThanOrEqual(1);
      expect(await s.countApprovalsSince(bob, 0)).toBe(0);
      expect(await s.purgeApprovals(1_000)).toBeGreaterThanOrEqual(1);
      expect(await s.getApproval(alice, "ap-1")).toBeUndefined();

      const pc = (p: Principal, sealed: string) => ({ principal: p, provider: "google", sealed, fingerprint: "fp", createdAt: 1, updatedAt: 1 });
      await s.putPersonalClient(pc(alice, "alice-client"));
      await s.putPersonalClient(pc(bob, "bob-client"));
      expect((await s.getPersonalClient(alice, "google"))!.sealed).toBe("alice-client");
      expect(await s.getPersonalClient(aliceElsewhere, "google")).toBeUndefined();
      await s.putPersonalClient(pc(alice, "alice-client-2")); // replaces
      expect((await s.listPersonalClients(alice)).map((c) => c.sealed)).toEqual(["alice-client-2"]);
      expect(await s.updatePersonalClientSealed(alice, "google", "stale", "x")).toBe(false);
      expect(await s.updatePersonalClientSealed(alice, "google", "alice-client-2", "alice-client-3")).toBe(true);
      expect(await s.deletePersonalClient(bob, "google")).toBe(true);
      expect(await s.deletePersonalClient(bob, "google")).toBe(false);
      expect(await s.deletePersonalClientsFor(alice)).toBe(1);
      expect(await s.getPersonalClient(alice, "google")).toBeUndefined();
    });

    it("counts the queue and the records still under another key", async () => {
      await ready;
      const s = ctx.store;
      const p: Principal = { issuer: "idp", id: "stats" };
      const before = await s.stats("k2");
      await s.enqueueRevocation({ id: "st-1", principal: p, appId: "notion", sealed: "v1.k1.a.b.c.d", attempts: 1, nextAt: 1, createdAt: 77 });
      await put(s, p, "notion", "v1.k1.a.b.c.d");
      await put(s, { ...p, id: "stats2" }, "notion", "v2.k2.a.b.c.d.e");
      await put(s, { ...p, id: "stats3" }, "notion", "v1.k2.a.b.c.d"); // current key but old format: still counted
      const after = await s.stats("k2");
      expect(after.revocationsQueued - before.revocationsQueued).toBe(1);
      expect(after.underOtherKey.grants - before.underOtherKey.grants).toBe(2);
      expect(after.underOtherKey.revocations - before.underOtherKey.revocations).toBe(1);
      expect(after.oldestRevocationAt).toBeLessThanOrEqual(77);
      await s.deleteRevocation("st-1");
    });
  });
}

contract("MemoryStore", async () => ({ store: new MemoryStore() }));
// These cases fake time through the `now` they pass, so Postgres is asked to trust the caller's clock here.
contract("PostgresStore (PGlite over the Postgres wire protocol)", async () => {
  const pg = await makePglite({ clock: "caller" });
  return { store: pg.store, close: pg.close };
});

describe("PostgresStore lease clock", () => {
  it("by default the database's clock decides when a lease has run out, not the caller's", async () => {
    const pg = await makePglite();
    try {
      const p: Principal = { issuer: "idp", id: "clock" };
      await put(pg.store, p);
      expect(await pg.store.acquireLease(p, "notion", "A", 0, 15_000)).toBeDefined();
      // An app server whose clock is far ahead still can't take a lease that is live.
      expect(await pg.store.acquireLease(p, "notion", "B", 9_000_000_000_000, 15_000)).toBeUndefined();
      expect((await pg.sql`select lease_expires from connector_grants`)[0]!.lease_expires).toSatisfy((v: unknown) => Math.abs(Number(v) - (Date.now() + 15_000)) < 5_000);
      await pg.store.releaseLease(p, "notion", "A");
      expect(await pg.store.acquireLease(p, "notion", "B", 0, 15_000)).toBeDefined();
    } finally {
      await pg.close();
    }
  });
});
