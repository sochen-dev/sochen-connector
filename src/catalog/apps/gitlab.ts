import type { CatalogAppInput } from "../schema.js";

export const gitlab: CatalogAppInput = {
  id: "gitlab",
  name: "GitLab",
  url: "https://gitlab.com/api/v4/mcp",
  issuer: "https://gitlab.com",
  description: "GitLab: projects, issues and merge requests.",
  risk: "act",
  scopes: ["mcp"],
  homepage: "https://gitlab.com",
};
