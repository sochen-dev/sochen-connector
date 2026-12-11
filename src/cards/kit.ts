import { clip } from "../api/shape.js";
import { CARD_LIMITS, callout, card, message, table, type CalloutNode, type CardNode, type CardSpec } from "./spec.js";

/**
 * What the built-in apps write their cards and previews with: dates, sizes and names as text. Everything is
 * worked out from the values themselves, never from the machine's clock, zone or language, so the same
 * data always gives the same card. Not part of the public API.
 */

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;
const STAMP = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::\d{2}(?:\.\d+)?)?\s*(Z|[+-]\d{2}:?\d{2})?)?$/i;

interface Stamp {
  readonly y: number;
  readonly m: number;
  readonly d: number;
  readonly time?: string;
  /** "UTC", "UTC+05:30", or "" when the text carries none. */
  readonly zone: string;
}

function stamp(v: unknown): Stamp | undefined {
  const hit = typeof v === "string" ? STAMP.exec(v.trim()) : null;
  if (!hit) return undefined;
  const [y, m, d] = [Number(hit[1]), Number(hit[2]), Number(hit[3])];
  if (m < 1 || m > 12 || d < 1 || d > 31) return undefined;
  const off = hit[6];
  const zone = !off ? "" : /^z$/i.test(off) || /^[+-]00:?00$/.test(off) ? "UTC" : `UTC${off.slice(0, 3)}:${off.slice(-2)}`;
  return { y, m, d, ...(hit[4] ? { time: `${hit[4]}:${hit[5]}` } : {}), zone };
}

const dayText = (s: Stamp, weekday = false) => `${weekday ? `${DAYS[new Date(Date.UTC(s.y, s.m - 1, s.d)).getUTCDay()]} ` : ""}${s.d} ${MONTHS[s.m - 1]} ${s.y}`;
const sameDay = (a: Stamp, b: Stamp) => a.y === b.y && a.m === b.m && a.d === b.d;

/** A date or date-time as it was written, in words: "9 Dec 2026, 14:30 UTC+05:30". Text that is not a date comes back as it is. */
export function dateText(v: unknown, zone?: unknown): string {
  const s = stamp(v);
  if (!s) return typeof v === "string" ? clip(v, 120) : "";
  const z = s.zone || (typeof zone === "string" ? zone : "");
  return s.time ? `${dayText(s)}, ${s.time}${z ? ` ${z}` : ""}` : dayText(s);
}

/**
 * When something happens, with its time zone when one is known: "Thu 31 Dec 2026, 15:00 to 16:00 UTC+05:30".
 * A zone written into the time wins; otherwise the named zone is shown; with neither, the card says so.
 */
export function whenText(start: unknown, end?: unknown, zone?: unknown, opts: { allDay?: boolean } = {}): string {
  const a = stamp(start);
  const b = stamp(end);
  if (!a) return [start, end].filter((x): x is string => typeof x === "string" && x !== "").map((x) => clip(x, 60)).join(" to ");
  if (!a.time || opts.allDay) {
    // An all-day event ends on the morning after its last day.
    const last = b ? new Date(Date.UTC(b.y, b.m - 1, b.d - 1)) : undefined;
    const lastDay = last && { y: last.getUTCFullYear(), m: last.getUTCMonth() + 1, d: last.getUTCDate(), zone: "" };
    return lastDay && !sameDay(a, lastDay) && Date.UTC(lastDay.y, lastDay.m - 1, lastDay.d) > Date.UTC(a.y, a.m - 1, a.d) ? `${dayText(a, true)} to ${dayText(lastDay, true)} (all day)` : `${dayText(a, true)} (all day)`;
  }
  const named = typeof zone === "string" && zone ? zone : "";
  const zoneOf = (s: Stamp) => s.zone || named;
  const z = zoneOf(a) ? ` ${zoneOf(a)}` : " (no time zone given)";
  if (!b || !b.time) return `${dayText(a, true)}, ${a.time}${z}`;
  if (sameDay(a, b) && zoneOf(a) === zoneOf(b)) return `${dayText(a, true)}, ${a.time} to ${b.time}${z}`;
  return `${dayText(a, true)}, ${a.time}${z} to ${dayText(b, true)}, ${b.time}${zoneOf(b) ? ` ${zoneOf(b)}` : ""}`;
}

/** A Unix time in seconds (a number, or Slack's "1767225600.000200") as "1 Jan 2026, 00:00 UTC". */
export function unixText(v: unknown): string {
  const n = typeof v === "number" ? v : typeof v === "string" && /^\d{9,11}(\.\d+)?$/.test(v) ? Number(v) : NaN;
  if (!Number.isFinite(n) || n <= 0 || n > 4_200_000_000) return "";
  return dateText(new Date(Math.floor(n) * 1000).toISOString());
}

/** A size in bytes, in words. */
export function sizeText(v: unknown): string {
  const n = typeof v === "number" ? v : NaN;
  if (!Number.isFinite(n) || n < 0) return "";
  if (n < 1000) return `${n} bytes`;
  const units = ["KB", "MB", "GB", "TB"];
  let x = n / 1000;
  let u = 0;
  while (x >= 1000 && u < units.length - 1) {
    x /= 1000;
    u += 1;
  }
  return `${x >= 100 ? Math.round(x) : Math.round(x * 10) / 10} ${units[u]}`;
}

const KINDS: Readonly<Record<string, string>> = {
  "application/vnd.google-apps.folder": "Folder",
  "application/vnd.google-apps.document": "Google Doc",
  "application/vnd.google-apps.spreadsheet": "Google Sheet",
  "application/vnd.google-apps.presentation": "Google Slides",
  "application/vnd.google-apps.form": "Google Form",
  "application/vnd.google-apps.drawing": "Google Drawing",
  "application/vnd.google-apps.shortcut": "Shortcut",
  "application/pdf": "PDF",
  "application/zip": "ZIP archive",
  "application/json": "JSON file",
  "text/plain": "Text file",
  "text/csv": "CSV file",
  "text/html": "HTML file",
  "text/markdown": "Markdown file",
  "application/msword": "Word document",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "Word document",
  "application/vnd.ms-excel": "Excel workbook",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "Excel workbook",
  "application/vnd.ms-powerpoint": "PowerPoint",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation": "PowerPoint",
};

/** What sort of file a MIME type is, in words. */
export function kindText(mime: unknown): string {
  if (typeof mime !== "string" || mime === "") return "File";
  const known = KINDS[mime.toLowerCase()];
  if (known) return known;
  const [top = "", sub = ""] = mime.toLowerCase().split("/");
  const name = sub.replace(/^(x-|vnd\.)/, "").split(/[.+;]/)[0]!.toUpperCase();
  if (top === "image" || top === "video" || top === "audio") return `${name} ${top}`.trim();
  return name ? `${clip(name, 24)} file` : "File";
}

/** Names or addresses in a row. */
export const names = (list: unknown): string => (Array.isArray(list) ? list.filter((x): x is string => typeof x === "string" && x !== "").join(", ") : typeof list === "string" ? list : "");

/** "Showing 20 of 134." when a list was cut, else nothing. */
export const shownOf = (shown: number, total: unknown, noun: string): string | undefined => (typeof total === "number" && total > shown ? `Showing ${shown} of ${total} ${noun}.` : undefined);

/** "3 files", "1 file". */
export const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** A block of text with nothing around it. */
export const textBlock = (body: unknown): CardNode => message({ body: typeof body === "string" ? body : "" });

/** Says so when a text is longer than a card shows, so a preview never passes off a part as the whole. */
export function cutNotice(text: unknown, what: string, max: number = CARD_LIMITS.body): CalloutNode | undefined {
  return typeof text === "string" && text.length > max ? callout("warning", `Only the start of the ${what} is shown`, `It is ${text.length.toLocaleString("en-US")} characters long; the first ${max.toLocaleString("en-US")} are shown here. The rest is sent as well.`) : undefined;
}

/** Rows of cells for a table, with a note that says how much of them is shown. */
export function gridTable(rows: readonly (readonly unknown[])[], opts: { header?: boolean } = {}): CardNode {
  const widest = rows.reduce((n, r) => Math.max(n, r.length), 0);
  const cols = Math.min(widest, CARD_LIMITS.columns);
  const head = opts.header && rows.length > 1 ? rows[0]! : [];
  // Everything goes in: the card is cut to its limits when it is cleaned, which notes that it was.
  const body = head.length ? rows.slice(1) : rows;
  const total = head.length ? rows.length - 1 : rows.length;
  const long = body.some((r) => r.some((c) => typeof c === "string" && c.length > CARD_LIMITS.cell));
  const notes = [total > CARD_LIMITS.rows ? `Showing ${CARD_LIMITS.rows} of ${total} rows.` : `${count(total, "row")}.`, widest > cols ? `Showing ${cols} of ${widest} columns.` : "", long ? "Long cells are cut." : ""].filter(Boolean);
  return table(head.map((c) => (c === null || c === undefined ? "" : String(c))), body, notes.join(" "));
}

/**
 * A preview for a tool that has not written its own: every field of the input, by name. Short values in a
 * table, long text in full underneath.
 */
export function fieldsPreview(title: string, source: string, input: unknown): CardSpec {
  const entries = input && typeof input === "object" && !Array.isArray(input) ? Object.entries(input as Record<string, unknown>) : [["input", input] as [string, unknown]];
  const short: [string, string][] = [];
  const long: CardNode[] = [];
  for (const [key, value] of entries) {
    if (value === undefined) continue;
    const text = typeof value === "string" ? value : (JSON.stringify(value) ?? "");
    // A table cell is one line, so anything with a line break or a tab goes in a block of its own.
    if (text.length <= 200 && !/[\r\n\t\u2028\u2029]/.test(text)) short.push([key, text]);
    else long.push({ type: "Section", title: key, children: [textBlock(text), cutNotice(text, key)].filter((n): n is CardNode => Boolean(n)) });
  }
  return card(title, [short.length ? table(["Field", "Value"], short) : undefined, ...long], source);
}

/** The day a date-time falls on, as it was written: "9 Dec 2026". */
export const dayOf = (v: unknown): string => (typeof v === "string" && /^\d{4}-\d{2}-\d{2}/.test(v) ? dateText(v.slice(0, 10)) : "");
