import type { CatalogAppInput } from "../schema.js";

export const paypal: CatalogAppInput = {
  id: "paypal",
  name: "PayPal",
  url: "https://mcp.paypal.com/mcp",
  issuer: "https://mcp.paypal.com",
  description: "PayPal: invoices, orders, payments and disputes (moves money).",
  risk: "money",
  homepage: "https://www.paypal.com",
};
