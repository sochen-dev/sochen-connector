import type { CatalogAppInput } from "../schema.js";

export const calendly: CatalogAppInput = {
  id: "calendly",
  name: "Calendly",
  url: "https://mcp.calendly.com",
  issuer: "https://calendly.com/",
  description: "Calendly: view event types, availability and bookings, and schedule or cancel events.",
  risk: "act",
  scopes: ["mcp:notetaker:read", "mcp:scheduling:read", "mcp:scheduling:write"],
  homepage: "https://calendly.com",
};
