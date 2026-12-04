import type { CatalogAppInput } from "../schema.js";

export const attio: CatalogAppInput = {
  id: "attio",
  name: "Attio",
  url: "https://mcp.attio.com/mcp",
  issuer: "https://app.attio.com",
  description: "Attio: CRM records, notes and tasks.",
  risk: "act",
  scopes: ["openid", "offline_access", "mcp"],
  homepage: "https://attio.com",
};
