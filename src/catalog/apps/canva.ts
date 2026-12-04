import type { CatalogAppInput } from "../schema.js";

export const canva: CatalogAppInput = {
  id: "canva",
  name: "Canva",
  url: "https://mcp.canva.com/mcp",
  issuer: "https://mcp.canva.com",
  description: "Canva: search, create and edit designs, and manage assets and folders.",
  risk: "act",
  scopes: [
    "profile:read",
    "design:meta:read",
    "design:content:write",
    "design:content:read",
    "folder:read",
    "folder:write",
    "brandtemplate:content:read",
    "brandtemplate:meta:read",
    "brandtemplate:content:write",
    "comment:write",
    "comment:read",
    "asset:read",
    "asset:write",
    "brandkit:read",
    "help:answers:read",
    "help:answers:write",
  ],
  homepage: "https://www.canva.com",
};
