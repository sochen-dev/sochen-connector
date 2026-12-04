import type { CatalogAppInput } from "../schema.js";

export const clickup: CatalogAppInput = {
  id: "clickup",
  name: "ClickUp",
  url: "https://mcp.clickup.com/mcp",
  issuer: "https://mcp.clickup.com",
  description: "ClickUp: tasks, lists, docs and time tracking.",
  risk: "act",
  scopes: ["read", "write"],
  homepage: "https://clickup.com",
};
