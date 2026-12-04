import type { CatalogAppInput } from "../schema.js";

export const todoist: CatalogAppInput = {
  id: "todoist",
  name: "Todoist",
  url: "https://ai.todoist.net/mcp",
  issuer: "https://todoist.com",
  description: "Todoist: read, add and complete tasks and projects.",
  risk: "act",
  scopes: ["data:read_write"],
  homepage: "https://todoist.com",
};
