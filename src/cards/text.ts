import { ConnectorError } from "../types.js";
import { cleanCard, type CardNode, type CardSpec } from "./spec.js";

const TONE = { info: "Note", success: "Done", warning: "Warning", danger: "Problem" } as const;
const indent = (text: string, pad: string) => text.split("\n").join(`\n${pad}`);
const fields = (pairs: readonly (readonly [string, string | undefined])[]) => pairs.filter(([, v]) => v).map(([k, v]) => `${k}: ${v}`);

function lines(node: CardNode): string[] {
  switch (node.type) {
    case "Section":
      return ["", node.title.toUpperCase(), ...node.children.flatMap(lines)];
    case "Stat":
      return [`${node.label}: ${node.value}${node.note ? ` (${node.note})` : ""}`];
    case "Table":
      return [...(node.columns.length ? [node.columns.join(" | ")] : []), ...node.rows.map((r) => r.join(" | ")), ...(node.note ? [node.note] : [])];
    case "List":
      return [...node.items.map((i) => `- ${indent(lines(i).join("\n"), "  ")}`), ...(node.note ? [node.note] : [])];
    case "Item":
      return [`${node.title}${node.meta ? ` (${node.meta})` : ""}`, ...(node.subtitle ? [node.subtitle] : []), ...(node.link ? [node.link] : [])];
    case "Message":
      return [...fields([["From", node.from], ["To", node.to], ["Cc", node.cc], ["Bcc", node.bcc], ["Date", node.date], ["Subject", node.subject]]), ...(node.body ? ["", node.body] : [])];
    case "Event":
      return [node.title, ...fields([["When", node.when], ["Where", node.where], ["Guests", node.attendees === undefined ? undefined : String(node.attendees)]]), ...(node.link ? [node.link] : [])];
    case "File":
      return [`${node.name}${node.kind ? ` (${node.kind})` : ""}${node.modified ? `, ${node.modified}` : ""}`, ...(node.link ? [node.link] : [])];
    case "Callout":
      return [`${TONE[node.tone]}: ${node.title}${node.text ? `\n${node.text}` : ""}`];
    case "Link":
      return [`${node.label}: ${node.url}`];
  }
}

/** A card as plain text, for channels that show nothing else (SMS, a terminal, a chat without rich content). */
export function toText(spec: CardSpec): string {
  const card = cleanCard(spec);
  if (!card) throw new ConnectorError("card_invalid", "That is not a card.");
  return [`${card.title}${card.source ? ` (${card.source})` : ""}`, ...card.children.flatMap(lines)].join("\n").replace(/\n{3,}/g, "\n\n").trim();
}
