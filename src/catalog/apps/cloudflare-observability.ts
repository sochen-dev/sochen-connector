import type { CatalogAppInput } from "../schema.js";

export const cloudflareObservability: CatalogAppInput = {
  id: "cloudflare-observability",
  name: "Cloudflare Observability",
  url: "https://observability.mcp.cloudflare.com/mcp",
  issuer: "https://observability.mcp.cloudflare.com",
  description: "Cloudflare: Workers logs and analytics (read and debug).",
  risk: "read",
  homepage: "https://www.cloudflare.com",
};
