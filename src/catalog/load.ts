import { ConnectorError } from "../types.js";
import type { ApiAppInput } from "./api.js";
import { validateApiApp } from "./api-validate.js";
import { type CatalogApp, type CatalogAppInput, createCatalogSchema, type McpApp } from "./schema.js";

/** What `loadCatalog` accepts: MCP entries (no `kind`, or "mcp") and API apps. */
export type AnyCatalogInput = CatalogAppInput | ApiAppInput;

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const v of Object.values(value as object)) deepFreeze(v);
  }
  return value;
}

/** Validates every entry, rejects duplicate ids and duplicate servers, and returns a frozen list. */
export function loadCatalog(entries: readonly AnyCatalogInput[], options: { allowInsecureLocalhost?: boolean } = {}): readonly CatalogApp[] {
  const allowLocal = options.allowInsecureLocalhost === true;
  const catalogAppSchema = createCatalogSchema(allowLocal);
  const seenIds = new Set<string>();
  const seenUrls = new Set<string>();
  const apps: CatalogApp[] = [];
  for (const entry of entries) {
    const id = typeof (entry as { id?: unknown })?.id === "string" ? (entry as { id: string }).id : "?";
    if (seenIds.has(id)) throw new ConnectorError("catalog_invalid", `Duplicate catalog id "${id}".`);
    if ((entry as { kind?: unknown })?.kind === "api") {
      // API apps hold functions and zod schemas: they are frozen shallowly, never deeply.
      apps.push(validateApiApp(entry as ApiAppInput, allowLocal));
      seenIds.add(id);
      continue;
    }
    const parsed = catalogAppSchema.safeParse(entry);
    if (!parsed.success) {
      throw new ConnectorError("catalog_invalid", `Catalog entry "${id}" is invalid: ${parsed.error.issues.map((i) => `${i.path.join(".")} ${i.message}`).join("; ")}`);
    }
    const app = { ...parsed.data, kind: "mcp" } as McpApp;
    if (seenUrls.has(app.url)) throw new ConnectorError("catalog_invalid", `Duplicate catalog url for "${app.id}".`);
    seenIds.add(app.id);
    seenUrls.add(app.url);
    apps.push(deepFreeze(app));
  }
  return Object.freeze(apps);
}
