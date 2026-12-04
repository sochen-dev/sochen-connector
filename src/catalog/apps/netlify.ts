import type { CatalogAppInput } from "../schema.js";

export const netlify: CatalogAppInput = {
  id: "netlify",
  name: "Netlify",
  url: "https://netlify-mcp.netlify.app/mcp",
  issuer: "https://netlify-mcp.netlify.app/",
  description: "Netlify: sites, deploys and settings.",
  risk: "act",
  scopes: [
    "offline_access",
    "read",
    "write",
    "claudeai",
  ],
  homepage: "https://www.netlify.com",
};
