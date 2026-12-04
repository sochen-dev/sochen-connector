import { createCipheriv, hkdfSync, randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createSealer } from "../src/crypto/index.js";
import { KEY_A, KEY_B } from "./helpers/env.js";

const ring = { current: "k1", keys: { k1: KEY_A } };
const ctx = ["issuer", "alice", "notion", "https://mcp.notion.com/mcp", "https://mcp.notion.com"];

describe("sealing", () => {
  it("round trips and never repeats a blob", () => {
    const s = createSealer(ring);
    const a = s.seal("grant", ctx, "secret-token");
    expect(s.open("grant", ctx, a)).toBe("secret-token");
    expect(s.seal("grant", ctx, "secret-token")).not.toBe(a);
    expect(a).not.toContain("secret-token");
  });

  it("detects tampering in every part", () => {
    const s = createSealer(ring);
    const parts = s.seal("grant", ctx, "secret-token").split(".");
    for (let i = 1; i < parts.length; i += 1) {
      const t = [...parts];
      t[i] = t[i]![0] === "A" ? `B${t[i]!.slice(1)}` : `A${t[i]!.slice(1)}`;
      expect(() => s.open("grant", ctx, t.join("."))).toThrow();
    }
  });

  it("refuses a blob whose tag, IV or salt has the wrong length", () => {
    const s = createSealer(ring);
    const parts = s.seal("grant", ctx, "secret-token").split(".");
    expect(s.open("grant", ctx, parts.join("."))).toBe("secret-token");
    for (const [i, len] of [[4, 4], [3, 8], [2, 8]] as const) {
      const t = [...parts];
      t[i] = Buffer.from(Buffer.from(parts[i]!, "base64url").subarray(0, len)).toString("base64url");
      expect(() => s.open("grant", ctx, t.join("."))).toThrow();
    }
  });

  it("fails when the context (person, app, URL, issuer) or the kind differs", () => {
    const s = createSealer(ring);
    const blob = s.seal("grant", ctx, "x");
    for (let i = 0; i < ctx.length; i += 1) {
      const other = [...ctx];
      other[i] = `${other[i]}!`;
      expect(() => s.open("grant", other, blob)).toThrow();
    }
    expect(() => s.open("pending", ctx, blob)).toThrow();
    // Length-prefixed: moving a boundary between fields changes the context.
    expect(() => s.open("grant", ["a", "bc"], s.seal("grant", ["ab", "c"], "x"))).toThrow();
  });

  it("opens with an old key, seals with the current one, and reseals", () => {
    const old = createSealer(ring);
    const blob = old.seal("grant", ctx, "x");
    const rotated = createSealer({ current: "k2", keys: { k1: KEY_A, k2: KEY_B } });
    expect(rotated.open("grant", ctx, blob)).toBe("x");
    expect(rotated.isStale(blob)).toBe(true);
    const fresh = rotated.reseal("grant", ctx, blob);
    expect(fresh.split(".")[1]).toBe("k2");
    expect(rotated.isStale(fresh)).toBe(false);
    // Once k1 is retired from the ring, the old blob no longer opens but the resealed one does.
    const retired = createSealer({ current: "k2", keys: { k2: KEY_B } });
    expect(() => retired.open("grant", ctx, blob)).toThrow();
    expect(retired.open("grant", ctx, fresh)).toBe("x");
  });

  it("fails closed on a bad or missing key", () => {
    expect(() => createSealer({ current: "nope", keys: { k1: KEY_A } })).toThrow();
    expect(() => createSealer({ current: "k1", keys: { k1: Buffer.alloc(16).toString("base64") } })).toThrow();
    expect(() => createSealer({ current: "k1", keys: {} })).toThrow();
    expect(() => createSealer(undefined as never)).toThrow();
  });
});

describe("sealed format v2", () => {
  // A v1 blob as 0.2.0 wrote it, so the old format stays readable.
  const v1 = (plaintext: string) => {
    const salt = randomBytes(16);
    const iv = randomBytes(12);
    const key = Buffer.from(hkdfSync("sha256", Buffer.from(KEY_A, "base64"), salt, "sochen-connector/v1/record-key", 32));
    const cipher = createCipheriv("aes-256-gcm", key, iv, { authTagLength: 16 });
    const lp = (p: string) => Buffer.concat([Buffer.from([0, 0, 0, Buffer.byteLength(p)]), Buffer.from(p)]);
    cipher.setAAD(Buffer.concat(["sochen-connector/v1", "grant", ...ctx, "k1"].map(lp)));
    const body = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
    return ["v1", "k1", salt, iv, cipher.getAuthTag(), body].map((p, i) => (i < 2 ? p : (p as Buffer).toString("base64url"))).join(".");
  };

  it("opens v1, calls it stale, and reseal turns it into v2", () => {
    const s = createSealer(ring);
    const old = v1("old-token");
    expect(s.open("grant", ctx, old)).toBe("old-token");
    expect(s.isStale(old)).toBe(true);
    const fresh = s.reseal("grant", ctx, old);
    expect(fresh.startsWith("v2.k1.")).toBe(true);
    expect(s.isStale(fresh)).toBe(false);
    expect(s.open("grant", ctx, fresh)).toBe("old-token");
  });

  it("refuses a flipped commitment byte and any wrong length", () => {
    const s = createSealer(ring);
    const parts = s.seal("grant", ctx, "x").split(".");
    expect(parts).toHaveLength(7);
    const commit = Buffer.from(parts[4]!, "base64url");
    commit[0]! ^= 1;
    expect(() => s.open("grant", ctx, [...parts.slice(0, 4), commit.toString("base64url"), ...parts.slice(5)].join("."))).toThrow(/Unreadable/);
    for (const [i, len] of [[2, 16], [3, 8], [4, 16], [5, 8]] as const) {
      const t = [...parts];
      t[i] = Buffer.from(parts[i]!, "base64url").subarray(0, len).toString("base64url");
      expect(() => s.open("grant", ctx, t.join("."))).toThrow(/Unreadable/);
    }
  });

  it("does not open a v2 blob as v1, or a v1 blob as v2", () => {
    const s = createSealer(ring);
    const v2parts = s.seal("grant", ctx, "x").split(".");
    expect(() => s.open("grant", ctx, ["v1", ...v2parts.slice(1)].join("."))).toThrow();
    expect(() => s.open("grant", ctx, ["v1", ...v2parts.slice(1, 4), ...v2parts.slice(5)].join("."))).toThrow();
    const old = v1("x").split(".");
    expect(() => s.open("grant", ctx, ["v2", ...old.slice(1)].join("."))).toThrow();
  });
});
