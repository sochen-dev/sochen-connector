import type { CatalogAppInput } from "../schema.js";

export const zerodhaKite: CatalogAppInput = {
  id: "zerodha-kite",
  name: "Zerodha Kite",
  url: "https://mcp.kite.trade/mcp",
  issuer: "https://mcp.kite.trade",
  description: "Zerodha Kite: portfolio, positions, market data and GTT orders for your Zerodha account.",
  risk: "money",
  scopes: ["default"],
  homepage: "https://zerodha.com",
};
