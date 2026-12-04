import type { CatalogAppInput } from "../schema.js";

export const miro: CatalogAppInput = {
  id: "miro",
  name: "Miro",
  url: "https://mcp.miro.com",
  issuer: "https://mcp.miro.com/",
  description: "Miro: read and edit boards.",
  risk: "act",
  scopes: [
    "boards:read",
    "boards:write",
    "openid",
    "email",
  ],
  homepage: "https://miro.com",
};
