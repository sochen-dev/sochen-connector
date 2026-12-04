import type { CatalogAppInput } from "../schema.js";

export const pagerduty: CatalogAppInput = {
  id: "pagerduty",
  name: "PagerDuty",
  url: "https://mcp.pagerduty.com/mcp",
  issuer: "https://app.pagerduty.com/global/oauth/anonymous",
  description: "PagerDuty: incidents, services and on-call.",
  risk: "act",
  homepage: "https://www.pagerduty.com",
};
