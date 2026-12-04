import type { CatalogAppInput } from "../schema.js";

export const ramp: CatalogAppInput = {
  id: "ramp",
  name: "Ramp",
  url: "https://mcp.ramp.com/mcp",
  issuer: "https://mcp.ramp.com",
  endpointOrigins: ["https://api.ramp.com"],
  description: "Ramp: cards, transactions, bills and reimbursements for a company (can move money).",
  risk: "money",
  homepage: "https://ramp.com",
};
