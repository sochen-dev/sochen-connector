import type { CatalogAppInput } from "../schema.js";

export const cashfree: CatalogAppInput = {
  id: "cashfree",
  name: "Cashfree",
  url: "https://mcp.cashfree.com/mcp",
  resource: "https://mcp.cashfree.com",
  issuer: "https://mcp.cashfree.com",
  description: "Cashfree: payments, payment links, refunds and settlements for merchants (moves money).",
  risk: "money",
  scopes: [
    "mcp-workflows-read",
    "mcp-workflows-write",
    "mcp-pg-write",
    "mcp-pg-read",
  ],
  homepage: "https://www.cashfree.com",
};
