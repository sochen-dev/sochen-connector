import { ConnectorError } from "../types.js";
import { cleanCard, type CardSpec } from "./spec.js";
import { CARD_CSS, viewOf, type View } from "./view.js";

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

function write(v: View): string {
  const cls = v.c ? ` class="${esc(v.c)}"` : "";
  // A link leaves the page with nothing: no referrer, no opener.
  const href = v.t === "a" && v.href ? ` href="${esc(v.href)}" target="_blank" rel="noopener noreferrer"` : "";
  const inner = [v.x !== undefined ? esc(v.x) : "", ...(v.k ?? []).map(write), ...(v.slot ?? []).map((child) => (v.each ? `<${v.each}>${node(child)}</${v.each}>` : node(child)))].join("");
  return `<${v.t}${cls}${href}>${inner}</${v.t}>`;
}

function node(value: unknown): string {
  const o = value as { type?: unknown } | null;
  const v = o && typeof o === "object" && typeof o.type === "string" ? viewOf(o.type, o as Record<string, unknown>) : undefined;
  return v ? write(v) : "";
}

/**
 * A card as static HTML: every value escaped, no scripts, no images, links marked noopener and noreferrer.
 * Put it in a page that carries `CARD_CSS`. The connector's approval page shows its previews this way.
 */
export function toCardHtml(spec: CardSpec): string {
  const card = cleanCard(spec);
  if (!card) throw new ConnectorError("card_invalid", "That is not a card.");
  return `<div class="sc-root">${node(card)}</div>`;
}

export { CARD_CSS };
