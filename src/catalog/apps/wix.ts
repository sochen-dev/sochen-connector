import type { CatalogAppInput } from "../schema.js";

export const wix: CatalogAppInput = {
  id: "wix",
  name: "Wix",
  url: "https://mcp.wix.com/mcp",
  issuer: "https://mcp.wix.com",
  description: "Wix: manage Wix sites, stores and business data.",
  risk: "act",
  scopes: ["offline_access"],
  homepage: "https://www.wix.com",
};
