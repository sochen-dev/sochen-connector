import type { CatalogAppInput } from "../schema.js";

export const fastmail: CatalogAppInput = {
  id: "fastmail",
  name: "Fastmail",
  url: "https://api.fastmail.com/mcp",
  issuer: "https://api.fastmail.com",
  description: "Fastmail: read, draft and send email, contacts and calendars.",
  risk: "message",
  scopes: ["https://www.fastmail.com/dev/mcp", "offline_access"],
  homepage: "https://www.fastmail.com",
};
