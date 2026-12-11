import { httpsUrl } from "./spec.js";

/**
 * How each component is laid out, as a tiny tree of plain elements. Both renderers read it: the server
 * writes it as escaped HTML (the approval page), and the card app in an MCP Apps iframe turns it into
 * React elements. Text is only ever text here: there is no way to carry markup through it.
 */
export interface View {
  /** The element. One of a fixed few. */
  readonly t: "article" | "header" | "section" | "div" | "h2" | "h3" | "p" | "span" | "dl" | "dt" | "dd" | "ul" | "li" | "table" | "thead" | "tbody" | "tr" | "th" | "td" | "a";
  /** Class names. */
  readonly c?: string;
  /** Text content. */
  readonly x?: string;
  readonly k?: readonly View[];
  /** For `a`: an https address, already checked. */
  readonly href?: string;
  /** The component's own children, which the caller renders in this place; `each` wraps every one. */
  readonly slot?: readonly unknown[];
  readonly each?: "li";
}

const s = (v: unknown): string => (typeof v === "string" ? v : typeof v === "number" && Number.isFinite(v) ? String(v) : "");
const arr = (v: unknown): readonly unknown[] => (Array.isArray(v) ? v : []);
const el = (t: View["t"], c: string, x?: string, k?: readonly (View | undefined | false)[]): View => ({ t, c, ...(x !== undefined ? { x } : {}), ...(k ? { k: k.filter((v): v is View => Boolean(v)) } : {}) });
const titled = (cls: string, title: string, link: unknown): View => {
  const href = httpsUrl(link);
  return href ? { t: "div", c: cls, k: [{ t: "a", c: "sc-a", x: title, href }] } : el("div", cls, title);
};
const field = (label: string, value: string): View[] => (value ? [el("dt", "sc-dt", label), el("dd", "sc-dd", value)] : []);
const TONES = new Set(["info", "success", "warning", "danger"]);

/** The layout of one component from its props. Unknown components lay out as nothing. */
export function viewOf(type: string, props: Readonly<Record<string, unknown>>): View | undefined {
  const p = props ?? {};
  switch (type) {
    case "Card":
      return el("article", "sc-card", undefined, [
        el("header", "sc-head", undefined, [s(p.source) ? el("div", "sc-source", s(p.source)) : undefined, el("h2", "sc-title", s(p.title))]),
        { t: "div", c: "sc-body", slot: arr(p.children) },
      ]);
    case "Section":
      return el("section", "sc-section", undefined, [s(p.title) ? el("h3", "sc-h", s(p.title)) : undefined, { t: "div", c: "sc-body", slot: arr(p.children) }]);
    case "Stat":
      return el("div", "sc-stat", undefined, [el("div", "sc-label", s(p.label)), el("div", s(p.value).length > 18 ? "sc-value sc-small" : "sc-value", s(p.value)), s(p.note) ? el("div", "sc-note", s(p.note)) : undefined]);
    case "Table": {
      const columns = arr(p.columns).map(s);
      const rows = arr(p.rows).map((r) => arr(r).map(s));
      return el("div", "sc-block", undefined, [
        el("div", "sc-tablewrap", undefined, [
          el("table", "sc-table", undefined, [
            columns.length ? el("thead", "", undefined, [el("tr", "", undefined, columns.map((c) => el("th", "", c)))]) : undefined,
            el("tbody", "", undefined, rows.map((r) => el("tr", "", undefined, r.map((c) => el("td", "", c))))),
          ]),
        ]),
        s(p.note) ? el("div", "sc-note", s(p.note)) : undefined,
      ]);
    }
    case "List":
      return el("div", "sc-block", undefined, [{ t: "ul", c: "sc-list", slot: arr(p.items), each: "li" }, s(p.note) ? el("div", "sc-note", s(p.note)) : undefined]);
    case "Item":
      return el("div", "sc-item", undefined, [el("div", "sc-main", undefined, [titled("sc-name", s(p.title), p.link), s(p.subtitle) ? el("div", "sc-sub", s(p.subtitle)) : undefined]), s(p.meta) ? el("div", "sc-meta", s(p.meta)) : undefined]);
    case "File":
      return el("div", "sc-item", undefined, [el("div", "sc-main", undefined, [titled("sc-name", s(p.name), p.link), s(p.kind) ? el("div", "sc-sub", s(p.kind)) : undefined]), s(p.modified) ? el("div", "sc-meta", s(p.modified)) : undefined]);
    case "Message": {
      const fields = [...field("From", s(p.from)), ...field("To", s(p.to)), ...field("Cc", s(p.cc)), ...field("Bcc", s(p.bcc)), ...field("Date", s(p.date))];
      return el("div", "sc-msg", undefined, [s(p.subject) ? el("div", "sc-name", s(p.subject)) : undefined, fields.length ? el("dl", "sc-fields", undefined, fields) : undefined, s(p.body) ? el("div", "sc-text", s(p.body)) : undefined]);
    }
    case "Event": {
      const href = httpsUrl(p.link);
      const guests = typeof p.attendees === "number" && Number.isFinite(p.attendees) ? `${p.attendees} ${p.attendees === 1 ? "guest" : "guests"}` : "";
      return el("div", "sc-event", undefined, [
        titled("sc-name", s(p.title), href),
        el("dl", "sc-fields", undefined, [...field("When", s(p.when)), ...field("Where", s(p.where)), ...field("Guests", guests)]),
      ]);
    }
    case "Callout":
      return el("div", `sc-callout sc-${TONES.has(s(p.tone)) ? s(p.tone) : "info"}`, undefined, [el("div", "sc-callout-title", s(p.title)), s(p.text) ? el("div", "sc-callout-text", s(p.text)) : undefined]);
    case "Link": {
      const href = httpsUrl(p.url);
      return href ? { t: "div", c: "sc-linkrow", k: [{ t: "a", c: "sc-link", x: s(p.label) || href, href }] } : undefined;
    }
    default:
      return undefined;
  }
}

/**
 * One stylesheet for both renderers. Colours follow the host's theme variables when an MCP Apps host
 * provides them, and otherwise the reader's light or dark preference. No images, fonts or imports.
 */
export const CARD_CSS: string = /* @__PURE__ */ [
  ".sc-root{--sc-fg:var(--color-text-primary,#16181d);--sc-muted:var(--color-text-secondary,#5c6370);--sc-bg:var(--color-background-primary,#fff);--sc-soft:var(--color-background-secondary,#f5f6f8);--sc-line:var(--color-border-primary,#e2e5ea);--sc-accent:var(--color-text-info,#1d5fd1);--sc-radius:var(--border-radius-lg,12px);font:14px/1.45 var(--font-sans,system-ui,-apple-system,'Segoe UI',Roboto,sans-serif);color:var(--sc-fg);text-align:left;-webkit-text-size-adjust:100%}",
  "@media(prefers-color-scheme:dark){.sc-root{--sc-fg:var(--color-text-primary,#eceef2);--sc-muted:var(--color-text-secondary,#a0a7b4);--sc-bg:var(--color-background-primary,#1b1d22);--sc-soft:var(--color-background-secondary,#25282f);--sc-line:var(--color-border-primary,#353944);--sc-accent:var(--color-text-info,#7fb0ff)}}",
  ".sc-root[data-theme=light]{--sc-fg:var(--color-text-primary,#16181d);--sc-muted:var(--color-text-secondary,#5c6370);--sc-bg:var(--color-background-primary,#fff);--sc-soft:var(--color-background-secondary,#f5f6f8);--sc-line:var(--color-border-primary,#e2e5ea);--sc-accent:var(--color-text-info,#1d5fd1)}",
  ".sc-root[data-theme=dark]{--sc-fg:var(--color-text-primary,#eceef2);--sc-muted:var(--color-text-secondary,#a0a7b4);--sc-bg:var(--color-background-primary,#1b1d22);--sc-soft:var(--color-background-secondary,#25282f);--sc-line:var(--color-border-primary,#353944);--sc-accent:var(--color-text-info,#7fb0ff)}",
  ".sc-root *{box-sizing:border-box;margin:0;padding:0}",
  ".sc-card{background:var(--sc-bg);border:1px solid var(--sc-line);border-radius:var(--sc-radius);padding:16px;max-width:680px;overflow:hidden}",
  ".sc-head{margin-bottom:12px}",
  ".sc-source{font-size:11px;font-weight:600;letter-spacing:.06em;text-transform:uppercase;color:var(--sc-muted);margin-bottom:2px}",
  ".sc-title{font-size:16px;line-height:1.3;font-weight:650;overflow-wrap:anywhere}",
  ".sc-body{display:flex;flex-wrap:wrap;gap:12px}",
  ".sc-body>*{flex:1 1 100%;min-width:0}",
  ".sc-body>.sc-stat{flex:1 1 130px}",
  ".sc-section{border-top:1px solid var(--sc-line);padding-top:12px}",
  ".sc-h{font-size:12px;font-weight:600;color:var(--sc-muted);margin-bottom:8px}",
  ".sc-stat{background:var(--sc-soft);border-radius:8px;padding:10px 12px}",
  ".sc-label{font-size:12px;color:var(--sc-muted)}",
  ".sc-value{font-size:18px;line-height:1.3;font-weight:650;overflow-wrap:anywhere}",
  ".sc-value.sc-small{font-size:14px;line-height:1.4}",
  ".sc-note{font-size:12px;color:var(--sc-muted);margin-top:6px}",
  ".sc-tablewrap{overflow-x:auto;border:1px solid var(--sc-line);border-radius:8px}",
  ".sc-table{border-collapse:collapse;width:100%;font-size:13px}",
  ".sc-table th,.sc-table td{padding:6px 10px;text-align:left;vertical-align:top;border-bottom:1px solid var(--sc-line);max-width:260px;overflow-wrap:anywhere}",
  ".sc-table th{background:var(--sc-soft);font-weight:600;white-space:nowrap}",
  ".sc-table tbody tr:last-child td{border-bottom:0}",
  ".sc-list{list-style:none}",
  ".sc-list>li{padding:10px 0;border-top:1px solid var(--sc-line)}",
  ".sc-list>li:first-child{border-top:0;padding-top:0}",
  ".sc-list>li:last-child{padding-bottom:0}",
  ".sc-item{display:flex;gap:12px;align-items:baseline;justify-content:space-between}",
  ".sc-main{min-width:0;flex:1}",
  ".sc-name{font-weight:600;overflow-wrap:anywhere}",
  ".sc-sub{color:var(--sc-muted);font-size:13px;overflow-wrap:anywhere;display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow:hidden}",
  ".sc-meta{color:var(--sc-muted);font-size:12px;white-space:nowrap;flex:none;max-width:45%;overflow:hidden;text-overflow:ellipsis}",
  ".sc-a,.sc-link{color:var(--sc-accent);text-decoration:none;cursor:pointer}",
  ".sc-a:hover,.sc-link:hover{text-decoration:underline}",
  ".sc-a:focus-visible,.sc-link:focus-visible{outline:2px solid var(--sc-accent);outline-offset:2px;border-radius:4px}",
  ".sc-fields{display:grid;grid-template-columns:max-content minmax(0,1fr);gap:2px 12px;font-size:13px;margin-top:4px}",
  ".sc-dt{color:var(--sc-muted)}",
  ".sc-dd{overflow-wrap:anywhere}",
  ".sc-text{white-space:pre-wrap;overflow-wrap:anywhere;background:var(--sc-soft);border-radius:8px;padding:10px 12px;margin-top:10px;font-size:13.5px}",
  ".sc-msg>.sc-text:first-child{margin-top:0}",
  ".sc-callout{border-left:3px solid var(--sc-accent);background:var(--sc-soft);border-radius:0 8px 8px 0;padding:8px 12px}",
  ".sc-callout-title{font-weight:600}",
  ".sc-callout-text{color:var(--sc-muted);font-size:13px;white-space:pre-wrap;overflow-wrap:anywhere;margin-top:2px}",
  ".sc-success{border-left-color:var(--color-text-success,#1f8a4c)}",
  ".sc-warning{border-left-color:var(--color-text-warning,#b7791f)}",
  ".sc-danger{border-left-color:var(--color-text-danger,#c53030)}",
  ".sc-link{display:inline-block;font-weight:600;border:1px solid var(--sc-line);border-radius:8px;padding:6px 12px}",
  ".sc-fallback{white-space:pre-wrap;overflow-wrap:anywhere;font-size:13px;color:var(--sc-fg)}",
  ".sc-quiet{color:var(--sc-muted);font-size:13px}",
  ".sc-url{overflow-wrap:anywhere;color:var(--sc-muted);font-weight:400}",
].join("");
