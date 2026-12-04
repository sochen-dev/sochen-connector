import type { CatalogAppInput } from "../schema.js";

export const huggingFace: CatalogAppInput = {
  id: "hugging-face",
  name: "Hugging Face",
  url: "https://huggingface.co/mcp",
  issuer: "https://huggingface.co",
  description: "Hugging Face: search models, datasets and papers, and manage repos.",
  risk: "act",
  scopes: [
    "openid",
    "profile",
    "read-mcp",
    "read-repos",
    "contribute-repos",
    "write-repos",
    "jobs",
  ],
  homepage: "https://huggingface.co",
};
