import { z } from "zod";
import { CALLOUT_TONES, type CardComponent } from "./spec.js";

/** One component as an OpenUI library declares it: a name, what it is for, and its props in the order their arguments are written. */
export interface CardComponentSpec {
  readonly name: CardComponent;
  readonly description: string;
  /** A zod object. Its keys, in order, are the positional arguments. */
  readonly props: z.ZodObject;
  /** The same thing as one line, for people and prompts. */
  readonly signature: string;
}

const text = z.string();
const maybe = z.string().nullish();
/** Children arrive as components the renderer has already built. */
const nodes = z.array(z.any());

/**
 * The component set as an OpenUI library spec. A host that draws OpenUI Lang registers one component per
 * entry (`defineComponent({ name, description, props, component })`, root `Card`) and then renders what
 * `toOpenUILang` writes. The connector's own renderer is built from this same list.
 */
export const cardLibrarySpec: { readonly root: "Card"; readonly components: readonly CardComponentSpec[] } = Object.freeze({
  root: "Card" as const,
  components: Object.freeze([
    { name: "Card", description: "The frame of one card: a title, what is inside, and where it comes from.", props: z.object({ title: text, children: nodes, source: maybe }), signature: "Card(title, children[], source?)" },
    { name: "Section", description: "A titled group inside a card.", props: z.object({ title: text, children: nodes }), signature: "Section(title, children[])" },
    { name: "Stat", description: "One labelled value.", props: z.object({ label: text, value: text, note: maybe }), signature: "Stat(label, value, note?)" },
    { name: "Table", description: "A small table of text cells.", props: z.object({ columns: z.array(text), rows: z.array(z.array(text)), note: maybe }), signature: "Table(columns[], rows[][], note?)" },
    { name: "List", description: "Rows: items, messages, events, files or links.", props: z.object({ items: nodes, note: maybe }), signature: "List(items[], note?)" },
    { name: "Item", description: "A row with a title, a second line and a short note at the side.", props: z.object({ title: text, subtitle: maybe, meta: maybe, link: maybe }), signature: "Item(title, subtitle?, meta?, link?)" },
    { name: "Message", description: "An email or chat message: who, when, subject and text.", props: z.object({ from: text, to: text, date: text, subject: text, body: text, cc: maybe, bcc: maybe }), signature: "Message(from, to, date, subject, body, cc?, bcc?)" },
    { name: "Event", description: "A calendar event: title, time, place and how many guests.", props: z.object({ title: text, when: text, where: maybe, attendees: z.number().nullish(), link: maybe }), signature: "Event(title, when, where?, attendees?, link?)" },
    { name: "File", description: "A file or folder: name, kind, when it changed, a link.", props: z.object({ name: text, kind: text, modified: maybe, link: maybe }), signature: "File(name, kind, modified?, link?)" },
    { name: "Callout", description: "A short notice.", props: z.object({ tone: z.enum(CALLOUT_TONES), title: text, text: maybe }), signature: "Callout(tone, title, text?)" },
    { name: "Link", description: "A link to an https address, opened by the host.", props: z.object({ label: text, url: text }), signature: "Link(label, url)" },
  ] satisfies CardComponentSpec[]),
});

/**
 * For hosts that let a model write cards of its own: the grammar and the component set, about 760
 * characters (some 205 tokens with common tokenizers, under 250 with any). Whatever a model writes with it
 * is still only drawn through the same eleven components. The connector's own cards never need it: they
 * are drawn from data, not written by a model.
 */
export const cardPrompt = [
  "Cards are OpenUI Lang: one `id = Component(args)` per line, root first. Arguments by position, text in double quotes, children as [ids] of later lines:",
  ...cardLibrarySpec.components.map((c) => c.signature),
  "No Section inside a Section. A List holds only Item, Message, Event, File, Link. tone: info, success, warning, danger. Links: https only. No HTML, no markdown.",
  'Example:\nroot = Card("Inbox", [l], "Gmail")\nl = List([a])\na = Item("Lunch?", "Ana", "10:42")',
].join("\n");
