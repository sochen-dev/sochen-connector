import type { CatalogAppInput } from "../schema.js";

export const prisma: CatalogAppInput = {
  id: "prisma",
  name: "Prisma Postgres",
  url: "https://mcp.prisma.io/mcp",
  issuer: "https://auth.prisma.io",
  description: "Prisma Postgres: databases and schema tools.",
  risk: "act",
  scopes: ["workspace:admin", "offline_access"],
  homepage: "https://www.prisma.io",
};
