import { plain } from "../api/shape.js";
import type { ApiApp, ApiTool } from "../catalog/api.js";
import { fieldsPreview } from "../cards/kit.js";
import { callout, card, cleanCard, cleanCardReport, httpsUrl, link, type CardSpec } from "../cards/spec.js";
import type { CallResult } from "./index.js";

const words = (name: string) => {
  const s = name.replace(/_/g, " ").trim();
  return s ? s[0]!.toUpperCase() + s.slice(1) : "Action";
};

/** How many characters `plain` takes out of the strings in a value: the ones a person would not see. */
function hiddenCharacters(value: unknown, depth = 0): number {
  if (typeof value === "string") return value.length - plain(value).length;
  if (!value || typeof value !== "object" || depth > 6) return 0;
  let n = 0;
  for (const v of Array.isArray(value) ? value : Object.values(value)) n += hiddenCharacters(v, depth + 1);
  return n;
}

/**
 * What an approval shows the person: the tool's own preview of this exact input, or every field by name
 * when it has none (or its preview fails). The card always names the app the call really goes to, and says
 * so when the input holds characters that cannot be seen.
 */
export function previewOf(app: ApiApp, tool: ApiTool | undefined, toolName: string, input: unknown): CardSpec {
  return previewReportOf(app, tool, toolName, input).card;
}

/**
 * `previewOf`, and whether the card shows all of the input. When something had to be cut to fit (a long
 * text, rows, items), the card opens with a warning and `complete` is false, so a page shows the exact
 * request as well.
 */
export function previewReportOf(app: ApiApp, tool: ApiTool | undefined, toolName: string, input: unknown): { card: CardSpec; complete: boolean } {
  let drawn: { card: CardSpec; cut: boolean } | undefined;
  if (tool?.preview) {
    try {
      drawn = cleanCardReport(tool.preview(input));
    } catch {
      drawn = undefined;
    }
  }
  const base = drawn && drawn.card.children.length > 0 ? drawn : cleanCardReport(fieldsPreview(words(toolName), app.name, input))!;
  const hidden = hiddenCharacters(input);
  const warn = [
    hidden > 0 ? callout("warning", "Hidden characters", `This holds ${hidden} invisible or direction-changing character${hidden === 1 ? "" : "s"} that cannot be shown here. They are sent as well.`) : undefined,
    base.cut ? callout("warning", "Not all of it fits here", "Some text, rows or items are cut short in this card. The exact request has all of it: read it before you approve.") : undefined,
  ].filter((n) => n !== undefined);
  return { card: cleanCard({ ...base.card, source: app.name, children: [...warn, ...base.card.children] })!, complete: !base.cut };
}

/** The card of a call that ran: the tool's own drawing of its answer, or, for anything that changed something, what was done. */
export function cardOfRun(app: ApiApp, tool: ApiTool, result: unknown, input: unknown, truncated: boolean): CardSpec | undefined {
  if (tool.card && !truncated) {
    try {
      const drawn = cleanCard(tool.card(result, input));
      if (drawn) return { ...drawn, source: app.name };
    } catch {
      // A card is an extra: a tool whose drawing fails still answers.
    }
  }
  if (tool.risk === "read") return undefined;
  const preview = previewOf(app, tool, tool.name, input);
  return cleanCard({ ...preview, children: [callout("success", "Done"), ...preview.children] });
}

/** Whether calling this tool can come back with a card. */
export const hasCard = (tool: ApiTool): boolean => typeof tool.card === "function" || tool.risk !== "read";

const REASONS: Readonly<Record<string, string>> = {
  not_allowed: "This is switched off here.",
  scope_not_granted: "The app was connected without the permission this needs.",
  approval_invalid: "That approval cannot be used for this call.",
  person_declined: "You declined this.",
  app_not_available: "This app is not available here.",
};

/**
 * A card for any answer of `connector.call`, for hosts that show one whatever happened: the tool's card,
 * the approval preview with a link to the approval page, a link to connect, or what went wrong. The link
 * only opens the page: approving is done there, by the person. Undefined for an answer that has no card.
 */
export function cardForResult(result: CallResult, names: { readonly appName?: string } = {}): CardSpec | undefined {
  const app = names.appName ?? "This app";
  const open = (label: string, url: string, lead: string) => {
    const href = httpsUrl(url);
    return href ? { text: lead, node: link(label, href) } : { text: `${lead} ${url}`, node: undefined };
  };
  switch (result.status) {
    case "ok":
      return result.card;
    case "needs_approval": {
      const preview = cleanCard(result.request.preview) ?? card(result.request.summary, []);
      const go = open("Open the approval page", result.request.approveUrl, "Nothing has happened yet. Open the approval page to check this, then approve or decline it there.");
      return cleanCard({ ...preview, children: [...preview.children, callout("warning", "Needs your approval", go.text), go.node].filter(Boolean) });
    }
    case "needs_sign_in": {
      const go = open(`Connect ${app}`, result.url, "Open the link to connect it, then ask again.");
      return card(app, [callout("info", `${app} is not connected`, go.text), go.node]);
    }
    case "needs_setup": {
      const go = open("Open the setup page", result.url, "It needs a one-time setup first. Open the link, then ask again.");
      return card(app, [callout("info", `${app} needs setting up`, go.text), go.node]);
    }
    case "denied":
      return card(app, [callout("danger", "Not allowed", REASONS[result.reason] ?? `Reason: ${result.reason}`)]);
    case "error":
      return card(app, [callout("danger", "That did not work", `${result.message} (${result.code})`)]);
  }
}
