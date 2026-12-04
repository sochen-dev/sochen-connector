import type { CatalogAppInput } from "../schema.js";

export const stripe: CatalogAppInput = {
  id: "stripe",
  name: "Stripe",
  url: "https://mcp.stripe.com",
  issuer: "https://access.stripe.com/mcp",
  description: "Stripe: payments, invoices, refunds, subscriptions and payouts (moves money).",
  risk: "money",
  scopes: ["mcp"],
  homepage: "https://stripe.com",
};
