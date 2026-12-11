/**
 * Gmail through the Gmail REST API (https://developers.google.com/workspace/gmail/api/reference/rest).
 * Scopes: https://developers.google.com/workspace/gmail/api/auth/scopes
 *
 * One scope covers every tool: gmail.modify (read, compose, send, labels, trash; never permanent delete).
 * It is a restricted scope: a host that offers this app to the public needs Google's app verification and
 * security assessment. A person using their own OAuth client for their own account does not.
 *
 * Deliberately not offered: permanent delete, filters, forwarding rules, delegates and every account setting.
 */
import { z } from "zod";
import { arr, clip, decodeBase64Text, htmlToText, plain, rec, str } from "../../api/shape.js";
import { defineApiTool, type ApiAppInput } from "../api.js";
import { emailList, googleAuth, gmailRaw, seg } from "../api-kit.js";
import { callout, card, file, item, list, message, section, stat, table } from "../../cards/spec.js";
import { count, kindText, names, sizeText, textBlock } from "../../cards/kit.js";

const SCOPE = "https://www.googleapis.com/auth/gmail.modify";
const U = "/gmail/v1/users/me";

const header = (headers: unknown, name: string): string | undefined => {
  const h = arr(headers).find((x) => str(rec(x)?.name)?.toLowerCase() === name);
  return str(rec(h)?.value);
};

/** One message as an agent needs it: who, what, the text (HTML turned to text, capped), and attachment names, never the bytes. */
function messageView(m: unknown, bodyMax: number) {
  const msg = rec(m) ?? {};
  const payload = rec(msg.payload) ?? {};
  const headers = payload.headers;
  const texts: string[] = [];
  const htmls: string[] = [];
  const attachments: { attachment_id: string; filename: string; mime_type: string; size: number }[] = [];
  const walk = (part: unknown, depth: number) => {
    const p = rec(part);
    if (!p || depth > 8) return;
    const body = rec(p.body);
    const mime = str(p.mimeType) ?? "";
    if (str(p.filename) && str(body?.attachmentId)) attachments.push({ attachment_id: body!.attachmentId, filename: plain(clip(p.filename, 200)), mime_type: mime, size: Number(body?.size) || 0 });
    else if (str(body?.data) && mime === "text/plain") texts.push(decodeBase64Text(body!.data));
    else if (str(body?.data) && mime === "text/html") htmls.push(decodeBase64Text(body!.data));
    for (const sub of arr(p.parts)) walk(sub, depth + 1);
  };
  walk(payload, 0);
  const text = texts.length ? texts.join("\n") : htmlToText(htmls.join("\n"), bodyMax);
  return {
    id: msg.id,
    thread_id: msg.threadId,
    labels: msg.labelIds,
    from: header(headers, "from"),
    to: header(headers, "to"),
    cc: header(headers, "cc"),
    subject: plain(header(headers, "subject") ?? ""),
    date: header(headers, "date"),
    text: plain(clip(text, bodyMax)),
    attachments,
  };
}

const people = z.object({ to: emailList().min(1).describe("Recipients."), cc: emailList().optional(), bcc: emailList().optional() });
const subject = z.string().min(1).max(300).refine((s) => !/[\r\n]/.test(s), "one line");
const bodyText = z.string().min(1).max(50_000).describe("Plain text.");

const ME = "Your Gmail account";
/** A read message as a row of a card: long text is cut, the full text stays in the tool's answer. */
const messageNode = (m: any, bodyMax: number, withSubject: boolean) => message({ from: m?.from, to: m?.to, cc: m?.cc, date: m?.date, subject: withSubject ? m?.subject || "(no subject)" : "", body: clip(str(m?.text) ?? "", bodyMax) });
const attachmentsNode = (m: any) => (arr(m?.attachments).length ? section("Attachments", [list(arr(m.attachments).map((a) => file({ name: a?.filename, kind: [kindText(a?.mime_type), sizeText(a?.size)].filter(Boolean).join(", ") })))]) : undefined);

export const gmail: ApiAppInput = {
  kind: "api",
  id: "gmail",
  name: "Gmail",
  description: "Gmail: search and read mail, draft, send and reply, organise with labels. Sending always asks the person first.",
  risk: "message",
  category: "email",
  homepage: "https://mail.google.com",
  baseUrl: "https://gmail.googleapis.com",
  docs: "https://developers.google.com/workspace/gmail/api/reference/rest",
  auth: googleAuth([SCOPE]),
  tools: [
    defineApiTool({
      name: "find_threads",
      description: "Search the person's mail and list matching conversations (id and a short snippet). Use Gmail search words such as 'from:ana newer_than:7d' or 'has:attachment'. Open a thread to read it.",
      risk: "read",
      input: z.object({
        query: z.string().max(500).optional().describe("Gmail search syntax. Empty means the most recent."),
        label_ids: z.array(z.string().max(100)).max(5).optional().describe("Only conversations with all of these label ids (see list_labels), e.g. INBOX."),
        max_results: z.number().int().min(1).max(25).default(10),
        page_token: z.string().max(500).optional(),
        include_spam_trash: z.boolean().default(false),
      }),
      request: (i) => ({ method: "GET", path: `${U}/threads`, query: { q: i.query, labelIds: i.label_ids, maxResults: i.max_results, pageToken: i.page_token, includeSpamTrash: i.include_spam_trash || undefined } }),
      shape: (b) => ({ threads: arr(rec(b)?.threads).map((t) => ({ id: rec(t)?.id, snippet: plain(clip(str(rec(t)?.snippet) ?? "", 300)) })), next_page_token: rec(b)?.nextPageToken, estimated_total: rec(b)?.resultSizeEstimate }),
      card: (r, i) => {
        const threads = arr(r?.threads);
        const notes = [typeof r?.estimated_total === "number" && r.estimated_total > threads.length ? `About ${r.estimated_total} in all.` : "", r?.next_page_token ? "More are available." : ""].filter(Boolean).join(" ");
        return card(i.query ? `Mail matching "${clip(i.query, 80)}"` : "Recent mail", [threads.length ? list(threads.map((t) => item(htmlToText(str(t?.snippet) ?? "", 300) || "(no preview)")), notes) : callout("info", "Nothing found", "No conversation matches.")]);
      },
    }),
    defineApiTool({
      name: "open_thread",
      description: "Read a whole conversation: each message's sender, recipients, subject, date, text (HTML mail is turned into plain text and long bodies are cut) and attachment names. The newest messages come last.",
      risk: "read",
      input: z.object({ thread_id: z.string().min(1).max(100), max_messages: z.number().int().min(1).max(20).default(10).describe("Keep only the newest this many.") }),
      request: (i) => ({ method: "GET", path: `${U}/threads/${seg(i.thread_id)}`, query: { format: "full" } }),
      shape: (b, { input }) => {
        const all = arr(rec(b)?.messages);
        const kept = all.slice(-input.max_messages);
        const each = Math.max(1000, Math.floor(30_000 / Math.max(1, kept.length)));
        return { thread_id: rec(b)?.id, total_messages: all.length, messages: kept.map((m) => messageView(m, each)) };
      },
      card: (r) => {
        const messages = arr(r?.messages);
        const total = typeof r?.total_messages === "number" ? r.total_messages : messages.length;
        return card(str(messages[0]?.subject) || "Conversation", [list(messages.map((m) => messageNode(m, 1200, false)), total > messages.length ? `Showing the newest ${messages.length} of ${total} messages.` : count(messages.length, "message"))]);
      },
    }),
    defineApiTool({
      name: "open_message",
      description: "Read one message: sender, recipients, subject, date, text and attachment names (attachment ids can be passed to fetch_attachment).",
      risk: "read",
      input: z.object({ message_id: z.string().min(1).max(100) }),
      request: (i) => ({ method: "GET", path: `${U}/messages/${seg(i.message_id)}`, query: { format: "full" } }),
      shape: (b) => messageView(b, 20_000),
      card: (r) => card("Message", [messageNode(r, 6000, true), attachmentsNode(r)]),
    }),
    defineApiTool({
      name: "fetch_attachment",
      description: "Download one attachment. Text-like files come back as text (cut to max_chars); anything else comes back as just its size, because binary data is not useful here.",
      risk: "read",
      input: z.object({ message_id: z.string().min(1).max(100), attachment_id: z.string().min(1).max(1000), max_chars: z.number().int().min(100).max(40_000).default(20_000) }),
      request: (i) => ({ method: "GET", path: `${U}/messages/${seg(i.message_id)}/attachments/${seg(i.attachment_id)}` }),
      shape: (b, { input }) => {
        const data = str(rec(b)?.data) ?? "";
        const bytes = Buffer.from(data.replace(/-/g, "+").replace(/_/g, "/"), "base64");
        const sample = bytes.subarray(0, 2000);
        const looksText = sample.length > 0 && !sample.includes(0) && Buffer.from(sample.toString("utf8"), "utf8").length > sample.length * 0.9;
        if (!looksText) return { size: bytes.length, text: null, note: "Not a text file, so its content is not returned." };
        const text = bytes.toString("utf8");
        return { size: bytes.length, text: plain(clip(text, input.max_chars)), truncated: text.length > input.max_chars };
      },
      card: (r) => card("Attachment", [stat("Size", sizeText(r?.size)), typeof r?.text === "string" ? textBlock(clip(r.text, 4000)) : callout("info", "Not a text file", "Its content is not shown."), typeof r?.text === "string" && (r.truncated === true || r.text.length > 4000) ? callout("info", "Only the start is shown") : undefined]),
    }),
    defineApiTool({
      name: "list_labels",
      description: "List the person's labels with their ids (system ones such as INBOX and UNREAD, and their own).",
      risk: "read",
      input: z.object({}),
      request: () => ({ method: "GET", path: `${U}/labels` }),
      shape: (b) => ({ labels: arr(rec(b)?.labels).map((l) => ({ id: rec(l)?.id, name: rec(l)?.name, type: rec(l)?.type })) }),
      card: (r) => {
        const labels = arr(r?.labels);
        return card(count(labels.length, "label"), [table(["Label", "Kind", "Id"], labels.slice(0, 60).map((l) => [l?.name, l?.type === "system" ? "Gmail's own" : "Yours", l?.id]), labels.length > 60 ? `Showing 60 of ${labels.length} labels.` : undefined)]);
      },
    }),
    defineApiTool({
      name: "save_draft",
      description: "Save a new draft email in the person's Gmail. Nothing is sent. Returns the draft id.",
      risk: "act",
      input: people.extend({ subject, body: bodyText, thread_id: z.string().max(100).optional().describe("Put the draft in this existing conversation.") }),
      request: (i) => ({ method: "POST", path: `${U}/drafts`, body: { message: { raw: gmailRaw({ to: i.to, cc: i.cc, bcc: i.bcc, subject: i.subject, body: i.body }), ...(i.thread_id ? { threadId: i.thread_id } : {}) } } }),
      shape: (b) => ({ draft_id: rec(b)?.id, message_id: rec(rec(b)?.message)?.id, thread_id: rec(rec(b)?.message)?.threadId }),
      preview: (i) => card("Save a draft", [message({ from: ME, to: names(i.to), cc: names(i.cc), bcc: names(i.bcc), subject: i.subject, body: i.body }), i.thread_id ? stat("In the conversation", i.thread_id) : undefined, callout("info", "Nothing is sent", "The draft is saved in Gmail.")]),
    }),
    defineApiTool({
      name: "update_draft",
      description: "Replace the content of an existing draft. Nothing is sent.",
      risk: "act",
      input: people.extend({ draft_id: z.string().min(1).max(100), subject, body: bodyText }),
      request: (i) => ({ method: "PUT", path: `${U}/drafts/${seg(i.draft_id)}`, body: { message: { raw: gmailRaw({ to: i.to, cc: i.cc, bcc: i.bcc, subject: i.subject, body: i.body }) } } }),
      shape: (b) => ({ draft_id: rec(b)?.id, message_id: rec(rec(b)?.message)?.id }),
      preview: (i) => card("Replace a draft", [stat("Draft", i.draft_id), message({ from: ME, to: names(i.to), cc: names(i.cc), bcc: names(i.bcc), subject: i.subject, body: i.body }), callout("info", "Nothing is sent", "What the draft says now is replaced with this.")]),
    }),
    defineApiTool({
      name: "send_draft",
      description: "Send a saved draft as it is. The person is asked to approve first.",
      risk: "message",
      input: z.object({ draft_id: z.string().min(1).max(100) }),
      request: (i) => ({ method: "POST", path: `${U}/drafts/send`, body: { id: i.draft_id } }),
      summarize: (i) => `Send the saved Gmail draft ${i.draft_id} (open it under Drafts in Gmail to check it first)`,
      shape: (b) => ({ sent: true, message_id: rec(b)?.id, thread_id: rec(b)?.threadId }),
      preview: (i) => card("Send a saved draft", [stat("Draft", i.draft_id), callout("warning", "The draft's text is not shown here", "This sends the draft exactly as it is saved in Gmail. Open it under Drafts in Gmail to check who it goes to and what it says.")]),
    }),
    defineApiTool({
      name: "send_message",
      description: "Send a new plain-text email from the person's Gmail. The person is asked to approve first.",
      risk: "message",
      input: people.extend({ subject, body: bodyText }),
      request: (i) => ({ method: "POST", path: `${U}/messages/send`, body: { raw: gmailRaw({ to: i.to, cc: i.cc, bcc: i.bcc, subject: i.subject, body: i.body }) } }),
      summarize: (i) => `Send an email to ${i.to.join(", ")}${i.cc?.length ? ` (cc ${i.cc.join(", ")})` : ""}${i.bcc?.length ? ` (bcc ${i.bcc.length})` : ""}: "${i.subject}"`,
      shape: (b) => ({ sent: true, message_id: rec(b)?.id, thread_id: rec(b)?.threadId }),
      preview: (i) => card("Send an email", [message({ from: ME, to: names(i.to), cc: names(i.cc), bcc: names(i.bcc), subject: i.subject, body: i.body })]),
    }),
    defineApiTool({
      name: "reply_to_message",
      description: "Reply in the same conversation to a message. The reply goes to whoever the message asked replies be sent to (or everyone on it, with reply_all). The person is asked to approve first.",
      risk: "message",
      input: z.object({ message_id: z.string().min(1).max(100).describe("The message being answered."), body: bodyText, reply_all: z.boolean().default(false) }),
      // Looks at the original first (its headers decide who gets the reply), then sends.
      request: (i) => ({ method: "GET", path: `${U}/messages/${seg(i.message_id)}`, query: { format: "metadata", metadataHeaders: ["From", "Reply-To", "To", "Cc", "Subject", "Message-ID", "References"] } }),
      next: (first, i) => {
        const m = rec(first) ?? {};
        const h = rec(m.payload)?.headers;
        const addr = (v: string | undefined) => (v ?? "").split(",").map((s) => /<([^<>@\s]+@[^<>\s]+)>/.exec(s)?.[1] ?? s.trim()).filter((s) => /^[^\s@<>",;]+@[^\s@<>",;]+$/.test(s));
        const to = addr(header(h, "reply-to") ?? header(h, "from"));
        const cc = i.reply_all ? [...addr(header(h, "to")), ...addr(header(h, "cc"))].filter((a) => !to.includes(a)) : [];
        const subj = header(h, "subject") ?? "";
        const id = header(h, "message-id");
        const refs = [header(h, "references"), id].filter(Boolean).join(" ");
        return { method: "POST", path: `${U}/messages/send`, body: { raw: gmailRaw({ to, cc: [...new Set(cc)], subject: /^re:/i.test(subj) ? subj : `Re: ${subj}`, body: i.body, ...(id ? { inReplyTo: id } : {}), ...(refs ? { references: refs } : {}) }), threadId: m.threadId } };
      },
      summarize: (i) => `Reply${i.reply_all ? " to everyone" : ""} to message ${i.message_id}`,
      shape: (b) => ({ sent: true, message_id: rec(b)?.id, thread_id: rec(b)?.threadId }),
      preview: (i) => card(i.reply_all ? "Reply to everyone" : "Reply to an email", [stat("In reply to message", i.message_id), message({ from: ME, to: i.reply_all ? "Everyone on the original message" : "Whoever the original message asks replies to go to", body: i.body }), callout("warning", "The recipients are not shown here", "The addresses and the subject are read from the original message when this runs. Open that message in Gmail to check who will get the reply.")]),
    }),
    defineApiTool({
      name: "change_labels",
      description: "Add and/or remove labels on a message (for example remove UNREAD to mark it read, or add STARRED). Use list_labels for ids.",
      risk: "act",
      input: z.object({ message_id: z.string().min(1).max(100), add_label_ids: z.array(z.string().max(100)).max(10).optional(), remove_label_ids: z.array(z.string().max(100)).max(10).optional() }),
      request: (i) => ({ method: "POST", path: `${U}/messages/${seg(i.message_id)}/modify`, body: { addLabelIds: i.add_label_ids ?? [], removeLabelIds: i.remove_label_ids ?? [] } }),
      shape: (b) => ({ message_id: rec(b)?.id, labels: rec(b)?.labelIds }),
      preview: (i) => card("Change labels on a message", [stat("Message", i.message_id), section("Labels to add", [i.add_label_ids?.length ? list(i.add_label_ids.map((l) => item(l))) : callout("info", "None")]), section("Labels to remove", [i.remove_label_ids?.length ? list(i.remove_label_ids.map((l) => item(l))) : callout("info", "None")])]),
    }),
    defineApiTool({
      name: "move_to_trash",
      description: "Move a message to the trash. It can be restored for about 30 days; this never deletes it permanently.",
      risk: "act",
      input: z.object({ message_id: z.string().min(1).max(100) }),
      request: (i) => ({ method: "POST", path: `${U}/messages/${seg(i.message_id)}/trash` }),
      shape: (b) => ({ message_id: rec(b)?.id, trashed: true }),
      preview: (i) => card("Move a message to the trash", [stat("Message", i.message_id), callout("info", "It can be restored", "It stays in the trash for about 30 days. Nothing is deleted for good.")]),
    }),
  ],
};
