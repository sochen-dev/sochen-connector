import type { CatalogAppInput } from "../schema.js";

export const gamma: CatalogAppInput = {
  id: "gamma",
  name: "Gamma",
  url: "https://mcp.gamma.app/mcp",
  resource: "https://mcp.gamma.app",
  issuer: "https://auth.gamma.app",
  description: "Gamma: generate and read presentations, docs and sites.",
  risk: "act",
  scopes: ["generate", "gamma:read"],
  homepage: "https://gamma.app",
};
