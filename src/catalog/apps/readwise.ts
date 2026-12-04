import type { CatalogAppInput } from "../schema.js";

export const readwise: CatalogAppInput = {
  id: "readwise",
  name: "Readwise",
  url: "https://mcp2.readwise.io/mcp",
  issuer: "https://readwise.io/o/",
  description: "Readwise: search and save highlights, documents and notes from Reader.",
  risk: "act",
  scopes: ["openid", "read", "write"],
  homepage: "https://readwise.io",
};
