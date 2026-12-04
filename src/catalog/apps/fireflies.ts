import type { CatalogAppInput } from "../schema.js";

export const fireflies: CatalogAppInput = {
  id: "fireflies",
  name: "Fireflies",
  url: "https://api.fireflies.ai/mcp",
  issuer: "https://api.fireflies.ai/",
  description: "Fireflies: search meeting transcripts, summaries and action items.",
  risk: "act",
  scopes: [
    "profile",
    "email",
    "meetings.upload",
    "askfred.read",
    "askfred.write",
  ],
  homepage: "https://fireflies.ai",
};
