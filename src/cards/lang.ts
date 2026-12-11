import { ConnectorError } from "../types.js";
import { cleanCard, type CardNode, type CardSpec } from "./spec.js";

/**
 * A string literal in OpenUI Lang. The language reads double-quoted strings as JSON strings, so this is
 * JSON text, with a few more characters written as \uXXXX because the language gives them a meaning before
 * it looks for strings at all: `<`, `>` and `]` (the `]]>openui:` markers that split a stored message),
 * the backtick (code fences), and the two Unicode line separators. A value can therefore never end its
 * string, start a statement, a comment, a fence or a marker, whatever it holds.
 */
export function quoteLang(value: string): string {
  return JSON.stringify(value).replace(/[<>`\]\u007f-\u009f\u2028\u2029]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

const strings = (xs: readonly string[]) => `[${xs.map(quoteLang).join(", ")}]`;
const refs = (ids: readonly string[]) => `[${ids.join(", ")}]`;

/** Arguments by position. A missing one in the middle is written as null; missing ones at the end are left off. */
function call(name: string, args: readonly (string | undefined)[]): string {
  let end = args.length;
  while (end > 0 && args[end - 1] === undefined) end -= 1;
  return `${name}(${args.slice(0, end).map((a) => a ?? "null").join(", ")})`;
}
const q = (s: string | undefined) => (s === undefined ? undefined : quoteLang(s));

/**
 * A card as OpenUI Lang: `root = Card(...)` first, then one statement per component, each on its own line,
 * arguments by position, children by reference. The card is cleaned first (see `cleanCard`), and every
 * string is written by `quoteLang`, never pasted in. The output is ASCII apart from the text of the values.
 */
export function toOpenUILang(spec: CardSpec): string {
  const cardSpec = cleanCard(spec);
  if (!cardSpec) throw new ConnectorError("card_invalid", "That is not a card.");
  const lines: string[] = [];
  let counter = 0;
  const idsFor = (nodes: readonly CardNode[]) => nodes.map(() => `n${(counter += 1)}`);
  const walk = (id: string, node: CardNode): void => {
    switch (node.type) {
      case "Section": {
        const ids = idsFor(node.children);
        lines.push(`${id} = ${call("Section", [quoteLang(node.title), refs(ids)])}`);
        node.children.forEach((c, i) => walk(ids[i]!, c));
        return;
      }
      case "List": {
        const ids = idsFor(node.items);
        lines.push(`${id} = ${call("List", [refs(ids), q(node.note)])}`);
        node.items.forEach((c, i) => walk(ids[i]!, c));
        return;
      }
      case "Stat":
        lines.push(`${id} = ${call("Stat", [quoteLang(node.label), quoteLang(node.value), q(node.note)])}`);
        return;
      case "Table":
        lines.push(`${id} = ${call("Table", [strings(node.columns), `[${node.rows.map(strings).join(", ")}]`, q(node.note)])}`);
        return;
      case "Item":
        lines.push(`${id} = ${call("Item", [quoteLang(node.title), q(node.subtitle), q(node.meta), q(node.link)])}`);
        return;
      case "Message":
        lines.push(`${id} = ${call("Message", [quoteLang(node.from), quoteLang(node.to), quoteLang(node.date), quoteLang(node.subject), quoteLang(node.body), q(node.cc), q(node.bcc)])}`);
        return;
      case "Event":
        lines.push(`${id} = ${call("Event", [quoteLang(node.title), quoteLang(node.when), q(node.where), node.attendees === undefined ? undefined : String(node.attendees), q(node.link)])}`);
        return;
      case "File":
        lines.push(`${id} = ${call("File", [quoteLang(node.name), quoteLang(node.kind), q(node.modified), q(node.link)])}`);
        return;
      case "Callout":
        lines.push(`${id} = ${call("Callout", [quoteLang(node.tone), quoteLang(node.title), q(node.text)])}`);
        return;
      case "Link":
        lines.push(`${id} = ${call("Link", [quoteLang(node.label), quoteLang(node.url)])}`);
        return;
    }
  };
  const ids = idsFor(cardSpec.children);
  lines.push(`root = ${call("Card", [quoteLang(cardSpec.title), refs(ids), q(cardSpec.source)])}`);
  cardSpec.children.forEach((c, i) => walk(ids[i]!, c));
  return lines.join("\n");
}
