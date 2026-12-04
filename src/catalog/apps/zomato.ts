import type { CatalogAppInput } from "../schema.js";

export const zomato: CatalogAppInput = {
  id: "zomato",
  name: "Zomato",
  url: "https://mcp-server.zomato.com/mcp",
  // Zomato states its issuer with a trailing slash.
  issuer: "https://mcp-server.zomato.com/",
  description: "Zomato: browse restaurants and order food (spends money).",
  risk: "money",
  scopes: ["mcp:tools", "mcp:resources", "mcp:prompts"],
  homepage: "https://www.zomato.com",
};
