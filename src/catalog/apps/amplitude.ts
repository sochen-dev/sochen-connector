import type { CatalogAppInput } from "../schema.js";

export const amplitude: CatalogAppInput = {
  id: "amplitude",
  name: "Amplitude",
  url: "https://mcp.amplitude.com/mcp",
  issuer: "https://mcp.amplitude.com",
  description: "Amplitude: product analytics queries and charts.",
  risk: "act",
  scopes: ["all:read", "all:write"],
  homepage: "https://amplitude.com",
};
