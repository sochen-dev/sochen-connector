import type { CatalogAppInput } from "../schema.js";

export const zapier: CatalogAppInput = {
  id: "zapier",
  name: "Zapier",
  url: "https://mcp.zapier.com/api/v1/connect",
  issuer: "https://mcp.zapier.com",
  description: "Zapier: run actions in the apps you connected to Zapier, such as email, sheets and CRMs.",
  risk: "message",
  scopes: ["openid", "profile", "email"],
  homepage: "https://zapier.com",
};
