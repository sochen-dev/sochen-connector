import { describe, expect, it } from "vitest";
import { builtinCatalog, loadCatalog } from "../src/catalog/index.js";

const base = { id: "x", name: "X", url: "https://x.example/mcp", issuer: "https://auth.x.example", description: "X.", risk: "act" as const, homepage: "https://x.example" };

describe("catalog", () => {
  it("ships 56 valid, frozen apps with the right risks", () => {
    expect(builtinCatalog.map((a) => a.id)).toEqual([
      "notion",
      "todoist",
      "ticktick",
      "airtable",
      "zomato",
      "linear",
      "canva",
      "dropbox",
      "monday",
      "clickup",
      "webflow",
      "wix",
      "paypal",
      "stripe",
      "razorpay",
      "cloudflare-observability",
      "sentry",
      "vercel",
      "zapier",
      "intercom",
      "calendly",
      "cal-com",
      "granola",
      "netlify",
      "supabase",
      "neon",
      "hugging-face",
      "zerodha-kite",
      "atlassian",
      "gamma",
      "miro",
      "fireflies",
      "fathom",
      "ramp",
      "readwise",
      "raindrop",
      "fastmail",
      "gitlab",
      "attio",
      "mixpanel",
      "amplitude",
      "posthog",
      "pagerduty",
      "circleci",
      "prisma",
      "context7",
      "deepl",
      "cashfree",
      "mercury",
      "lucid",
      "gmail",
      "google-calendar",
      "google-drive",
      "google-sheets",
      "outlook",
      "slack",
    ]);
    expect(builtinCatalog.find((a) => a.id === "zomato")!.risk).toBe("money");
    expect(Object.isFrozen(builtinCatalog)).toBe(true);
    expect(Object.isFrozen(builtinCatalog[0])).toBe(true);
  });

  it("rejects duplicates, non-https URLs, odd ids, unknown fields and control characters", () => {
    expect(() => loadCatalog([base, base])).toThrow(/Duplicate/);
    expect(() => loadCatalog([base, { ...base, id: "y" }])).toThrow(/Duplicate catalog url/);
    expect(() => loadCatalog([{ ...base, url: "http://x.example/mcp" }])).toThrow();
    expect(() => loadCatalog([{ ...base, url: "https://u:p@x.example/mcp" }])).toThrow();
    expect(() => loadCatalog([{ ...base, id: "Bad_Id" }])).toThrow();
    expect(() => loadCatalog([{ ...base, id: "1app" }])).toThrow(); // eve connection names start with a letter
    expect(() => loadCatalog([{ ...base, extra: 1 } as never])).toThrow();
    expect(() => loadCatalog([{ ...base, description: "a\u0000b" }])).toThrow();
    expect(() => loadCatalog([{ ...base, icon: "https://elsewhere.example/i.png" }])).toThrow();
    expect(() => loadCatalog([{ ...base, issuer: undefined as never }])).toThrow();
  });
});
