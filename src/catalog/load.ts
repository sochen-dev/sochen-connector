import { ConnectorError } from "../types.js";
import { type CatalogApp, type CatalogAppInput, createCatalogSchema } from "./schema.js";

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const v of Object.values(value as object)) deepFreeze(v);
  }
  return value;
}

/** Validates every entry, rejects duplicate ids and duplicate servers, and returns a frozen list. */
export function loadCatalog(entries: readonly CatalogAppInput[], options: { allowInsecureLocalhost?: boolean } = {}): readonly CatalogApp[] {
  const catalogAppSchema = createCatalogSchema(options.allowInsecureLocalhost === true);
  const seenIds = new Set<string>();
  const seenUrls = new Set<string>();
  const apps: CatalogApp[] = [];
  for (const entry of entries) {
    const parsed = catalogAppSchema.safeParse(entry);
    if (!parsed.success) {
      const id = typeof (entry as { id?: unknown })?.id === "string" ? (entry as { id: string }).id : "?";
      throw new ConnectorError("catalog_invalid", `Catalog entry "${id}" is invalid: ${parsed.error.issues.map((i) => `${i.path.join(".")} ${i.message}`).join("; ")}`);
    }
    const app = parsed.data;
    if (seenIds.has(app.id)) throw new ConnectorError("catalog_invalid", `Duplicate catalog id "${app.id}".`);
    if (seenUrls.has(app.url)) throw new ConnectorError("catalog_invalid", `Duplicate catalog url for "${app.id}".`);
    seenIds.add(app.id);
    seenUrls.add(app.url);
    apps.push(app);
  }
  return deepFreeze(apps);
}
