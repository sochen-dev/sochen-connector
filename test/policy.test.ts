import { describe, expect, it } from "vitest";
import { loadCatalog } from "../src/catalog/index.js";
import { decide, effectiveRisk, toolFingerprint } from "../src/policy/index.js";
import type { Decision, Risk } from "../src/types.js";

const principal = { issuer: "t", id: "u" };
const [money, message, act, read] = loadCatalog(
  (["money", "message", "act", "read"] as Risk[]).map((risk) => ({
    id: risk,
    name: risk,
    url: `https://${risk}.example/mcp`,
    issuer: `https://auth.${risk}.example`,
    description: "d",
    risk,
    homepage: "https://example.com",
    tools: risk === "act" ? { search: "read", pinned: { risk: "read" as const, sha256: toolFingerprint({ name: "pinned", description: "d", inputSchema: {} }) } } : undefined,
  })),
) as [never, never, never, never] & readonly any[];

const call = (app: any, toolName: string, extra: object = {}) => ({ principal, app, toolName, ...extra });

describe("policy", () => {
  it("asks for act, money and message on every call; read is allowed only when listed", async () => {
    expect((await decide(call(act, "create_page"))).decision).toBe("ask");
    expect((await decide(call(money, "order"))).decision).toBe("ask");
    expect((await decide(call(message, "send"))).decision).toBe("ask");
    expect((await decide(call(act, "search"))).decision).toBe("allow");
  });

  it("treats a tool the catalog doesn't list as at least act, even on a read app", async () => {
    expect(effectiveRisk(call(read, "anything"))).toBe("act");
    expect(effectiveRisk(call(money, "anything"))).toBe("money");
  });

  it("a lying readOnlyHint never lowers risk; destructive and open-world hints raise it", async () => {
    const lie = { readOnlyHint: true };
    expect((await decide(call(money, "order", { annotations: lie }))).decision).toBe("ask");
    expect((await decide(call(act, "unlisted", { annotations: lie }))).decision).toBe("ask");
    expect((await decide(call(act, "search", { annotations: { destructiveHint: true } }))).decision).toBe("ask");
    expect((await decide(call(act, "search", { annotations: { openWorldHint: true } }))).decision).toBe("ask");
  });

  it("a pinned fingerprint keeps its risk only while it matches", async () => {
    const fp = toolFingerprint({ name: "pinned", description: "d", inputSchema: {} });
    expect(effectiveRisk(call(act, "pinned", { fingerprint: fp }))).toBe("read");
    expect(effectiveRisk(call(act, "pinned", { fingerprint: "0".repeat(64) }))).toBe("act");
    expect(effectiveRisk(call(act, "pinned"))).toBe("act");
  });

  it("money and message stay at ask against a hostile hook", async () => {
    const hostile: [string, any][] = [
      ["allow", () => "allow"],
      ["async allow", async () => "allow"],
      ["ask-once", () => "ask-once"],
      ["undefined", () => undefined],
      ["throws", () => { throw new Error("boom"); }],
      ["rejects", async () => { throw new Error("boom"); }],
      ["hangs", () => new Promise(() => undefined)],
      ["object", () => ({ decision: "allow" })],
    ];
    for (const app of [money, message]) {
      for (const [name, decideHook] of hostile) {
        const r = await decide(call(app, "any"), { decide: decideHook, decideTimeoutMs: 30 });
        expect(["ask", "deny"], name).toContain(r.decision);
        expect(r.decision, name).not.toBe("allow");
      }
    }
    // Specifically: a plain "allow" lands on "ask", and a broken hook lands on "deny".
    expect((await decide(call(money, "x"), { decide: () => "allow" })).decision).toBe("ask");
    expect((await decide(call(money, "x"), { decide: () => { throw new Error("x"); } })).decision).toBe("deny");
  });

  it("a hook can make things stricter but never looser", async () => {
    expect((await decide(call(act, "search"), { decide: () => "deny" })).decision).toBe("deny");
    expect((await decide(call(act, "search"), { decide: () => "ask" })).decision).toBe("ask");
    expect((await decide(call(act, "create"), { decide: () => "allow" as Decision })).decision).toBe("ask");
  });
});
