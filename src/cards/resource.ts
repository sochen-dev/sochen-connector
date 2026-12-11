import { createHash } from "node:crypto";
import { CARD_APP_JS, CARD_APP_SHA256 } from "./app.generated.js";
import { CARD_CSS } from "./view.js";

/** The one UI resource the gateway serves: the card app. */
export const CARD_RESOURCE_URI = "ui://sochen-connector/card";
/** Where a gateway result carries its card: in `_meta`, which hosts give the app and not the model. */
export const CARD_RESULT_META_KEY = "sochen-connector/card";
/** The MIME type MCP Apps hosts expect for an HTML app. */
export const CARD_RESOURCE_MIME_TYPE = "text/html;profile=mcp-app";

/**
 * What the app asks of its host: nothing. No origin to connect to, none to load from, no frames, no base
 * address, no device permission. A host builds the iframe's content security policy from this.
 */
export const CARD_RESOURCE_META = Object.freeze({
  ui: Object.freeze({
    csp: Object.freeze({ connectDomains: Object.freeze([] as string[]), resourceDomains: Object.freeze([] as string[]), frameDomains: Object.freeze([] as string[]), baseUriDomains: Object.freeze([] as string[]) }),
    prefersBorder: false,
  }),
});

const sha256 = (text: string) => createHash("sha256").update(text, "utf8").digest("base64");
const PAGE_CSS = `html,body{margin:0;padding:0;background:transparent}body{padding:1px}${CARD_CSS}`;

/**
 * The document's own policy, on top of whatever the host enforces: nothing loads from anywhere, nothing
 * connects anywhere, no frames, no forms, and the only script and stylesheet that run are the two inlined
 * here, named by their hashes. So text cannot become code even if it were somehow written into the page.
 */
export const CARD_RESOURCE_CSP = `default-src 'none'; script-src 'sha256-${CARD_APP_SHA256}'; style-src 'sha256-${sha256(PAGE_CSS)}'; img-src 'none'; font-src 'none'; connect-src 'none'; frame-src 'none'; object-src 'none'; form-action 'none'; base-uri 'none'`;

let cached: string | undefined;

/** The card app as one self-contained HTML document: styles and script inlined, nothing fetched. */
export function cardResourceHtml(): string {
  cached ??= `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${CARD_RESOURCE_CSP}"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light dark"><title>Card</title><style>${PAGE_CSS}</style></head><body class="sc-root"><div id="card"></div><script>${CARD_APP_JS}</script></body></html>`;
  return cached;
}
