import { airtable } from "./apps/airtable.js";
import { notion } from "./apps/notion.js";
import { ticktick } from "./apps/ticktick.js";
import { todoist } from "./apps/todoist.js";
import { zomato } from "./apps/zomato.js";
import { loadCatalog } from "./load.js";

export { loadCatalog } from "./load.js";
export type { CatalogApp, CatalogAppInput, ToolEntry } from "./schema.js";
export { catalogAppSchema, createCatalogSchema } from "./schema.js";

/** The apps this release ships. Only code review of this directory changes it: neither users nor the model can add apps. */
export const builtinCatalog = loadCatalog([notion, todoist, ticktick, airtable, zomato]);
