import type { CatalogAppInput } from "../schema.js";

export const vercel: CatalogAppInput = {
  id: "vercel",
  name: "Vercel",
  url: "https://mcp.vercel.com",
  issuer: "https://vercel.com",
  endpointOrigins: ["https://api.vercel.com"],
  description: "Vercel: projects, deployments, logs and domains.",
  risk: "act",
  scopes: ["openid"],
  homepage: "https://vercel.com",
};
