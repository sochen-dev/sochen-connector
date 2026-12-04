import type { CatalogAppInput } from "../schema.js";

export const linear: CatalogAppInput = {
  id: "linear",
  name: "Linear",
  url: "https://mcp.linear.app/mcp",
  issuer: "https://mcp.linear.app",
  description: "Linear: issues, projects and cycles, read and update.",
  risk: "act",
  scopes: ["read", "write"],
  homepage: "https://linear.app",
};
