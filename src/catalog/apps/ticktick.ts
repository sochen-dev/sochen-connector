import type { CatalogAppInput } from "../schema.js";

export const ticktick: CatalogAppInput = {
  id: "ticktick",
  name: "TickTick",
  url: "https://mcp.ticktick.com",
  resource: "https://mcp.ticktick.com/",
  issuer: "https://ticktick.com",
  // TickTick's token and registration endpoints live on its API host, not the issuer's.
  endpointOrigins: ["https://api.ticktick.com"],
  description: "TickTick: tasks, habits and lists.",
  risk: "act",
  scopes: ["tasks:read", "tasks:write"],
  homepage: "https://ticktick.com",
};
