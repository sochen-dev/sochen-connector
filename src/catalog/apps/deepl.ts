import type { CatalogAppInput } from "../schema.js";

export const deepl: CatalogAppInput = {
  id: "deepl",
  name: "DeepL",
  url: "https://mcp.deepl.com/v1/mcp",
  issuer: "https://mcp.deepl.com/",
  description: "DeepL: translate text and documents.",
  risk: "act",
  scopes: ["offline_access"],
  homepage: "https://www.deepl.com",
};
