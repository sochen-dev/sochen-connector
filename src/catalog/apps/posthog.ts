import type { CatalogAppInput } from "../schema.js";

export const posthog: CatalogAppInput = {
  id: "posthog",
  name: "PostHog",
  url: "https://mcp.posthog.com/mcp",
  issuer: "https://oauth.posthog.com",
  description: "PostHog: analytics, flags and experiments.",
  risk: "act",
  homepage: "https://posthog.com",
};
