import type { CatalogAppInput } from "../schema.js";

export const sentry: CatalogAppInput = {
  id: "sentry",
  name: "Sentry",
  url: "https://mcp.sentry.dev/mcp",
  issuer: "https://mcp.sentry.dev",
  description: "Sentry: issues, errors and releases for your projects.",
  risk: "act",
  scopes: [
    "org:read",
    "project:write",
    "team:write",
    "event:write",
    "alerts:write",
  ],
  homepage: "https://sentry.io",
};
