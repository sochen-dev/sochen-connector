import type { CatalogAppInput } from "../schema.js";

export const neon: CatalogAppInput = {
  id: "neon",
  name: "Neon",
  url: "https://mcp.neon.tech/mcp",
  issuer: "https://mcp.neon.tech",
  description: "Neon: Postgres projects, branches and queries.",
  risk: "act",
  scopes: ["read", "write"],
  homepage: "https://neon.com",
};
