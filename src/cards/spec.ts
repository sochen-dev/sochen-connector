import { clip, plain } from "../api/shape.js";

/**
 * A card: a small tree from a fixed set of components, drawn by the connector from typed data (a tool's
 * shaped result, or the exact input an approval is bound to). No model writes it. It is plain JSON, so any
 * host can draw it with its own components, or turn it into OpenUI Lang, text or HTML with the functions
 * beside this file.
 */
export interface CardSpec {
  readonly type: "Card";
  readonly title: string;
  /** Where it comes from, e.g. the app's name. */
  readonly source?: string;
  readonly children: readonly CardNode[];
}

export interface SectionNode {
  readonly type: "Section";
  readonly title: string;
  readonly children: readonly CardNode[];
}
export interface StatNode {
  readonly type: "Stat";
  readonly label: string;
  readonly value: string;
  readonly note?: string;
}
export interface TableNode {
  readonly type: "Table";
  readonly columns: readonly string[];
  readonly rows: readonly (readonly string[])[];
  readonly note?: string;
}
export interface ListNode {
  readonly type: "List";
  readonly items: readonly CardNode[];
  readonly note?: string;
}
export interface ItemNode {
  readonly type: "Item";
  readonly title: string;
  readonly subtitle?: string;
  readonly meta?: string;
  /** https only. */
  readonly link?: string;
}
export interface MessageNode {
  readonly type: "Message";
  readonly from: string;
  readonly to: string;
  readonly date: string;
  readonly subject: string;
  readonly body: string;
  readonly cc?: string;
  readonly bcc?: string;
}
export interface EventNode {
  readonly type: "Event";
  readonly title: string;
  /** Already written out, with its time zone where one is known. */
  readonly when: string;
  readonly where?: string;
  /** How many guests. */
  readonly attendees?: number;
  readonly link?: string;
}
export interface FileNode {
  readonly type: "File";
  readonly name: string;
  /** What sort of file, in words: "Google Doc", "PDF", "Folder". */
  readonly kind: string;
  readonly modified?: string;
  readonly link?: string;
}
export type CalloutTone = "info" | "success" | "warning" | "danger";
export interface CalloutNode {
  readonly type: "Callout";
  readonly tone: CalloutTone;
  readonly title: string;
  readonly text?: string;
}
export interface LinkNode {
  readonly type: "Link";
  readonly label: string;
  /** https only. */
  readonly url: string;
}

export type CardNode = SectionNode | StatNode | TableNode | ListNode | ItemNode | MessageNode | EventNode | FileNode | CalloutNode | LinkNode;
export type CardComponent = "Card" | CardNode["type"];

/** The whole set, in the order the library lists them. Nothing else can appear in a card. */
export const CARD_COMPONENTS = ["Card", "Section", "Stat", "Table", "List", "Item", "Message", "Event", "File", "Callout", "Link"] as const satisfies readonly CardComponent[];
export const CALLOUT_TONES = ["info", "success", "warning", "danger"] as const satisfies readonly CalloutTone[];

/** What may sit where. A section holds no sections; a list holds only rows. */
const IN_SECTION = new Set<string>(["Stat", "Table", "List", "Item", "Message", "Event", "File", "Callout", "Link"]);
const IN_CARD = new Set<string>(["Section", ...IN_SECTION]);
const IN_LIST = new Set<string>(["Item", "Message", "Event", "File", "Link"]);

/** Sizes a card is cut to. A body may be as long as the longest message a tool sends, so a preview never hides part of one. */
export const CARD_LIMITS = { nodes: 200, children: 60, columns: 12, rows: 60, cell: 300, line: 300, subtitle: 600, people: 14_000, body: 50_000, note: 600, url: 2048 } as const;

type Loose = string | number | boolean | null | undefined;
const raw = (v: unknown): string => (typeof v === "string" ? v : typeof v === "number" && Number.isFinite(v) ? String(v) : typeof v === "boolean" ? String(v) : "");
/** One line of display text: no control or direction-changing characters, no line breaks, cut to size. */
/** Set while `cleanCard` runs: whether it had to cut anything to fit. It runs synchronously, so one flag is enough. */
let cutting: { cut: boolean } | undefined;
const fit = (text: string, max: number): string => {
  if (text.length > max && cutting) cutting.cut = true;
  return clip(text, max);
};
const some = <T>(xs: readonly T[], max: number): readonly T[] => {
  if (xs.length > max && cutting) cutting.cut = true;
  return xs.slice(0, max);
};
const line = (v: unknown, max: number = CARD_LIMITS.line): string => fit(plain(raw(v)).replace(/\s*[\r\n\t\u2028\u2029]+\s*/g, " ").trim(), max);
/** Text that keeps its line breaks. */
const block = (v: unknown, max: number): string => fit(plain(raw(v)).replace(/\r\n?|[\u2028\u2029]/g, "\n").replace(/\t/g, "  "), max).trimEnd();
const opt = (s: string): string | undefined => (s === "" ? undefined : s);

/** A link a card may carry: https, a host name with a dot, no credentials, at most 2048 characters. Anything else is dropped. */
export function httpsUrl(v: unknown): string | undefined {
  if (typeof v !== "string" || v.length === 0 || v.length > CARD_LIMITS.url || /[\x00-\x20\x7f]/.test(v)) return undefined;
  try {
    const u = new URL(v);
    // A name with a dot: no bare hosts such as "localhost" or an intranet name.
    return u.protocol === "https:" && !u.username && !u.password && /^[^.]+(\.[^.]+)+$/.test(u.hostname) ? u.href : undefined;
  } catch {
    return undefined;
  }
}

type Maybe<T> = T | undefined | null | false;
const present = <T>(xs: readonly Maybe<T>[]): T[] => xs.filter((x): x is T => Boolean(x));

// ---- builders: what tools write cards with ----
export const card = (title: Loose, children: readonly Maybe<CardNode>[], source?: Loose): CardSpec => ({ type: "Card", title: raw(title), ...(raw(source) ? { source: raw(source) } : {}), children: present(children) });
export const section = (title: Loose, children: readonly Maybe<CardNode>[]): SectionNode => ({ type: "Section", title: raw(title), children: present(children) });
export const stat = (label: Loose, value: Loose, note?: Loose): StatNode => ({ type: "Stat", label: raw(label), value: raw(value), ...(raw(note) ? { note: raw(note) } : {}) });
export const table = (columns: readonly Loose[], rows: readonly (readonly unknown[])[], note?: Loose): TableNode => ({ type: "Table", columns: columns.map(raw), rows: rows.map((r) => r.map(cellText)), ...(raw(note) ? { note: raw(note) } : {}) });
export const list = (items: readonly Maybe<CardNode>[], note?: Loose): ListNode => ({ type: "List", items: present(items), ...(raw(note) ? { note: raw(note) } : {}) });
export const item = (title: Loose, subtitle?: Loose, meta?: Loose, link?: Loose): ItemNode => ({ type: "Item", title: raw(title), ...(raw(subtitle) ? { subtitle: raw(subtitle) } : {}), ...(raw(meta) ? { meta: raw(meta) } : {}), ...(raw(link) ? { link: raw(link) } : {}) });
export const message = (m: { from?: Loose; to?: Loose; cc?: Loose; bcc?: Loose; date?: Loose; subject?: Loose; body?: Loose }): MessageNode => ({ type: "Message", from: raw(m.from), to: raw(m.to), date: raw(m.date), subject: raw(m.subject), body: raw(m.body), ...(raw(m.cc) ? { cc: raw(m.cc) } : {}), ...(raw(m.bcc) ? { bcc: raw(m.bcc) } : {}) });
export const event = (e: { title?: Loose; when?: Loose; where?: Loose; attendees?: number; link?: Loose }): EventNode => ({ type: "Event", title: raw(e.title), when: raw(e.when), ...(raw(e.where) ? { where: raw(e.where) } : {}), ...(typeof e.attendees === "number" ? { attendees: e.attendees } : {}), ...(raw(e.link) ? { link: raw(e.link) } : {}) });
export const file = (f: { name?: Loose; kind?: Loose; modified?: Loose; link?: Loose }): FileNode => ({ type: "File", name: raw(f.name), kind: raw(f.kind), ...(raw(f.modified) ? { modified: raw(f.modified) } : {}), ...(raw(f.link) ? { link: raw(f.link) } : {}) });
export const callout = (tone: CalloutTone, title: Loose, text?: Loose): CalloutNode => ({ type: "Callout", tone, title: raw(title), ...(raw(text) ? { text: raw(text) } : {}) });
/** A link, or nothing when the address is not https. */
export const link = (label: Loose, url: Loose): LinkNode | undefined => (httpsUrl(url) ? { type: "Link", label: raw(label), url: raw(url) } : undefined);

/** A table cell: text as it is, numbers and booleans written out, anything else as compact JSON. */
export function cellText(v: unknown): string {
  if (v === null || v === undefined) return "";
  if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") return raw(v);
  try {
    return JSON.stringify(v) ?? "";
  } catch {
    return "";
  }
}

/**
 * The one gate every card goes through before it is shown or serialized. It returns a fresh tree that has
 * only the eleven components, in places they are allowed, with every string made plain and cut to size and
 * every link checked. Whatever else was in the object is gone. Undefined when the value is not a card.
 */
export function cleanCard(value: unknown): CardSpec | undefined {
  return cleanCardReport(value)?.card;
}

/**
 * `cleanCard`, and whether it had to cut something to fit (text, rows, columns, items or nodes). A preview
 * that was cut says so, and the approval page then shows the exact request open.
 */
export function cleanCardReport(value: unknown): { card: CardSpec; cut: boolean } | undefined {
  const outer = cutting;
  cutting = { cut: false };
  try {
    const card = cleanTree(value);
    return card ? { card, cut: cutting.cut } : undefined;
  } finally {
    cutting = outer;
  }
}

function cleanTree(value: unknown): CardSpec | undefined {
  const root = obj(value);
  if (!root || root.type !== "Card") return undefined;
  const budget = { left: CARD_LIMITS.nodes };
  const children = kids(root.children, IN_CARD, budget);
  const source = line(root.source, 80);
  return { type: "Card", title: line(root.title) || "Result", ...(source ? { source } : {}), children };
}

const obj = (v: unknown): Record<string, unknown> | undefined => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined);

function kids(value: unknown, allowed: ReadonlySet<string>, budget: { left: number }): CardNode[] {
  const out: CardNode[] = [];
  if (!Array.isArray(value)) return out;
  for (const v of value) {
    if (out.length >= CARD_LIMITS.children || budget.left <= 0) {
      if (cutting) cutting.cut = true;
      break;
    }
    const o = obj(v);
    if (!o || typeof o.type !== "string" || !allowed.has(o.type)) continue;
    const node = clean(o, budget);
    if (node) out.push(node);
  }
  return out;
}

function clean(o: Record<string, unknown>, budget: { left: number }): CardNode | undefined {
  budget.left -= 1;
  const url = httpsUrl(o.link);
  const withLink = url ? { link: url } : {};
  switch (o.type) {
    case "Section":
      return { type: "Section", title: line(o.title), children: kids(o.children, IN_SECTION, budget) };
    case "Stat": {
      const note = opt(line(o.note));
      return { type: "Stat", label: line(o.label, 120), value: line(o.value), ...(note ? { note } : {}) };
    }
    case "Table": {
      const columns = some(Array.isArray(o.columns) ? o.columns : [], CARD_LIMITS.columns).map((c) => line(c, 120));
      const rows = some(Array.isArray(o.rows) ? o.rows : [], CARD_LIMITS.rows).map((r) => some(Array.isArray(r) ? r : [], CARD_LIMITS.columns).map((c) => line(cellText(c), CARD_LIMITS.cell)));
      const note = opt(line(o.note));
      return { type: "Table", columns, rows, ...(note ? { note } : {}) };
    }
    case "List": {
      const note = opt(line(o.note));
      return { type: "List", items: kids(o.items, IN_LIST, budget), ...(note ? { note } : {}) };
    }
    case "Item": {
      const subtitle = opt(line(o.subtitle, CARD_LIMITS.subtitle));
      const meta = opt(line(o.meta, 160));
      return { type: "Item", title: line(o.title), ...(subtitle ? { subtitle } : {}), ...(meta ? { meta } : {}), ...withLink };
    }
    case "Message": {
      const cc = opt(line(o.cc, CARD_LIMITS.people));
      const bcc = opt(line(o.bcc, CARD_LIMITS.people));
      return { type: "Message", from: line(o.from, CARD_LIMITS.people), to: line(o.to, CARD_LIMITS.people), date: line(o.date, 120), subject: line(o.subject, 400), body: block(o.body, CARD_LIMITS.body), ...(cc ? { cc } : {}), ...(bcc ? { bcc } : {}) };
    }
    case "Event": {
      const where = opt(line(o.where));
      const n = typeof o.attendees === "number" && Number.isFinite(o.attendees) ? Math.min(100_000, Math.max(0, Math.floor(o.attendees))) : undefined;
      return { type: "Event", title: line(o.title), when: line(o.when), ...(where ? { where } : {}), ...(n !== undefined ? { attendees: n } : {}), ...withLink };
    }
    case "File": {
      const modified = opt(line(o.modified, 120));
      return { type: "File", name: line(o.name), kind: line(o.kind, 120), ...(modified ? { modified } : {}), ...withLink };
    }
    case "Callout": {
      const text = opt(block(o.text, CARD_LIMITS.note));
      const tone = (CALLOUT_TONES as readonly unknown[]).includes(o.tone) ? (o.tone as CalloutTone) : "info";
      return { type: "Callout", tone, title: line(o.title), ...(text ? { text } : {}) };
    }
    case "Link": {
      const href = httpsUrl(o.url);
      return href ? { type: "Link", label: line(o.label, 120) || href, url: href } : undefined;
    }
    default:
      return undefined;
  }
}
