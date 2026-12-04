import type { CatalogAppInput } from "../schema.js";

export const airtable: CatalogAppInput = {
  id: "airtable",
  name: "Airtable",
  url: "https://mcp.airtable.com/mcp",
  resource: "https://mcp.airtable.com",
  issuer: "https://airtable.com/oauth2/v1",
  description: "Airtable: bases, tables and records.",
  risk: "act",
  scopes: [
    "data.records:read",
    "data.records:write",
    "schema.bases:read",
    "schema.bases:write",
    "data.recordComments:read",
    "data.recordComments:write",
    "workspacesAndBases:read",
  ],
  homepage: "https://airtable.com",
};
