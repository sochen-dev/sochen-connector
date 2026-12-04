import type { CatalogAppInput } from "../schema.js";

export const fathom: CatalogAppInput = {
  id: "fathom",
  name: "Fathom",
  url: "https://api.fathom.ai/mcp",
  issuer: "https://api.fathom.ai",
  endpointOrigins: ["https://fathom.video"],
  description: "Fathom: search meeting recordings, summaries and transcripts.",
  risk: "act",
  scopes: ["mcp"],
  homepage: "https://fathom.video",
};
