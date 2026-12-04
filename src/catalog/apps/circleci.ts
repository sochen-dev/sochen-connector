import type { CatalogAppInput } from "../schema.js";

export const circleci: CatalogAppInput = {
  id: "circleci",
  name: "CircleCI",
  url: "https://mcp.circleci.com/v1/mcp",
  issuer: "https://app.circleci.com",
  description: "CircleCI: pipelines, jobs and test results.",
  risk: "act",
  homepage: "https://circleci.com",
};
