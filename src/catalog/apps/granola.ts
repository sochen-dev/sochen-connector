import type { CatalogAppInput } from "../schema.js";

export const granola: CatalogAppInput = {
  id: "granola",
  name: "Granola",
  url: "https://mcp.granola.ai/mcp",
  issuer: "https://mcp-auth.granola.ai",
  description: "Granola: search meeting notes and transcripts.",
  risk: "act",
  scopes: ["mcp"],
  homepage: "https://www.granola.ai",
};
