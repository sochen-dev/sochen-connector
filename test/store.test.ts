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
      // A nonce can be set only while none is set yet.
      await s.insertPending(pending(alice, "t2"));
      expect(await s.transitionPending("t2", ["created"], { status: "created", nonceHash: "first" }, null)).toBe(true);
      expect(await s.transitionPending("t2", ["created"], { status: "created", nonceHash: "second" }, null)).toBe(false);
      expect((await s.getPending("t2"))!.nonceHash).toBe("first");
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
  });
}

contract("MemoryStore", async () => ({ store: new MemoryStore() }));
contract("PostgresStore (PGlite over the Postgres wire protocol)", async () => {
  const pg = await makePglite();
  return { store: pg.store, close: pg.close };
});
