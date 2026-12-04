import type { CatalogAppInput } from "../schema.js";

export const intercom: CatalogAppInput = {
  id: "intercom",
  name: "Intercom",
  url: "https://mcp.intercom.com/mcp",
  issuer: "https://mcp.intercom.com",
  description: "Intercom: read and reply to customer conversations and tickets.",
  risk: "message",
  scopes: ["mcp", "operator"],
  homepage: "https://www.intercom.com",
};
