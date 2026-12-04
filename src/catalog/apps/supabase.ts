import type { CatalogAppInput } from "../schema.js";

export const supabase: CatalogAppInput = {
  id: "supabase",
  name: "Supabase",
  url: "https://mcp.supabase.com/mcp",
  issuer: "https://api.supabase.com",
  description: "Supabase: projects, databases and edge functions.",
  risk: "act",
  scopes: [
    "organizations:read",
    "projects:read",
    "projects:write",
    "database:write",
    "database:read",
    "analytics:read",
    "secrets:read",
    "edge_functions:read",
    "edge_functions:write",
    "environment:read",
    "environment:write",
    "storage:read",
    "storage:write",
  ],
  homepage: "https://supabase.com",
};
