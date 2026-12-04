import type { CatalogAppInput } from "../schema.js";

export const raindrop: CatalogAppInput = {
  id: "raindrop",
  name: "Raindrop.io",
  url: "https://api.raindrop.io/rest/v2/ai/mcp",
  issuer: "https://api.raindrop.io",
  description: "Raindrop.io: search and manage bookmarks and collections.",
  risk: "act",
  scopes: ["read", "write"],
  homepage: "https://raindrop.io",
};
