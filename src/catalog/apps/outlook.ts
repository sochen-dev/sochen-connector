/**
 * Outlook and Microsoft 365 through Microsoft Graph v1.0.
 * Mail: https://learn.microsoft.com/graph/api/resources/mail-api-overview
 * Calendar: https://learn.microsoft.com/graph/api/resources/calendar
 * To Do: https://learn.microsoft.com/graph/api/resources/todo-overview
 * Permissions: https://learn.microsoft.com/graph/permissions-reference
 *
 * Delegated permissions only: Mail.ReadWrite, Mail.Send, Calendars.ReadWrite, Tasks.ReadWrite and
 * offline_access. None needs admin consent in a personal account; a work or school tenant may require it.
 * Microsoft does not require its own review of a multi-tenant app for these permissions, but unverified
 * publishers get a consent warning until the host's app is publisher-verified.
 *
 * Deliberately not offered: deleting mail, mail rules and forwarding, mailbox settings, inviting guests
 * (Graph emails guests the moment an event is created, so events here have none), and sharing.
 */
import { z } from "zod";
import { arr, clip, htmlToText, plain, rec, str } from "../../api/shape.js";
import { defineApiTool, type ApiAppInput } from "../api.js";
import { ConnectorError } from "../../types.js";
import { emailList, isoDate, isoDateTime, microsoftAuth, seg, timeZone } from "../api-kit.js";
import { callout, card, event, file, item, link, list, message, section, stat } from "../../cards/spec.js";
import { count, dateText, dayOf, kindText, names, sizeText, textBlock, whenText } from "../../cards/kit.js";

const MAIL = "Mail.ReadWrite";
const SEND = "Mail.Send";
const CAL = "Calendars.ReadWrite";
const TASKS = "Tasks.ReadWrite";
const M = "/v1.0/me";

const addr = (a: unknown) => {
  const e = rec(rec(a)?.emailAddress);
  return e ? { name: plain(String(e.name ?? "")), address: e.address } : undefined;
};
const recipients = (list: readonly string[] | undefined) => (list ?? []).map((address) => ({ emailAddress: { address } }));

const mailSummary = (m: unknown) => {
  const v = rec(m) ?? {};
  return { id: v.id, subject: plain(clip(str(v.subject) ?? "", 300)), from: addr(v.from), received: v.receivedDateTime, unread: v.isRead === false ? true : undefined, has_attachments: v.hasAttachments === true ? true : undefined, preview: plain(clip(str(v.bodyPreview) ?? "", 300)), conversation_id: v.conversationId, link: v.webLink };
};

const subject = z.string().min(1).max(300).refine((s) => !/[\r\n]/.test(s), "one line");
const bodyText = z.string().min(1).max(50_000).describe("Plain text.");
const mailBody = (i: { to: readonly string[]; cc?: readonly string[]; subject: string; body: string }) => ({ subject: i.subject, body: { contentType: "Text", content: i.body }, toRecipients: recipients(i.to), ccRecipients: recipients(i.cc) });
const FOLDERS = z.enum(["inbox", "sentitems", "drafts", "archive", "deleteditems", "junkemail"]);

const ME = "Your Outlook account";
const who = (a: any): string => (a?.name && a?.address && a.name !== a.address ? `${a.name} <${a.address}>` : str(a?.address) ?? str(a?.name) ?? "");

export const outlook: ApiAppInput = {
  kind: "api",
  id: "outlook",
  name: "Outlook",
  description: "Outlook and Microsoft 365: search, read, draft, send and reply to mail; list and create calendar events; read and add To Do tasks. Sending always asks the person first.",
  risk: "message",
  category: "email",
  homepage: "https://outlook.office.com",
  baseUrl: "https://graph.microsoft.com",
  docs: "https://learn.microsoft.com/graph/api/overview",
  auth: microsoftAuth(["offline_access", MAIL, SEND, CAL, TASKS]),
  tools: [
    defineApiTool({
      name: "search_mail",
      description: "Search the person's mail, or list the newest messages of a folder. Returns sender, subject, date and a short preview. Open a message to read it.",
      risk: "read",
      scopes: [MAIL],
      input: z.object({ query: z.string().max(300).optional().describe("Words to find (Outlook search). Empty: the newest."), folder: FOLDERS.default("inbox"), max_results: z.number().int().min(1).max(25).default(10) }),
      request: (i) => {
        const q = i.query?.replace(/["\\]/g, " ").trim();
        return { method: "GET", path: `${M}/mailFolders/${i.folder}/messages`, query: { $top: i.max_results, $select: "id,subject,from,receivedDateTime,isRead,hasAttachments,bodyPreview,conversationId,webLink", ...(q ? { $search: `"${q}"` } : { $orderby: "receivedDateTime desc" }) } };
      },
      shape: (b) => ({ messages: arr(rec(b)?.value).map(mailSummary) }),
      card: (r, i) => {
        const messages = arr(r?.messages);
        return card(i.query ? `Mail matching "${clip(i.query, 80)}"` : "Recent mail", [messages.length ? list(messages.map((m) => item(`${m?.unread ? "(unread) " : ""}${m?.subject || "(no subject)"}`, [m?.from?.name || m?.from?.address, m?.preview].filter(Boolean).join(": "), dayOf(m?.received), m?.link))) : callout("info", "Nothing found", "No message matches.")]);
      },
    }),
    defineApiTool({
      name: "read_mail",
      description: "Read one message: sender, recipients, subject, date, the text (HTML is turned into plain text, long bodies are cut) and attachment names.",
      risk: "read",
      scopes: [MAIL],
      input: z.object({ message_id: z.string().min(1).max(300) }),
      request: (i) => ({ method: "GET", path: `${M}/messages/${seg(i.message_id)}`, query: { $select: "id,subject,from,toRecipients,ccRecipients,receivedDateTime,body,hasAttachments,conversationId,webLink", $expand: "attachments($select=id,name,contentType,size)" }, headers: { prefer: 'outlook.body-content-type="text"' } }),
      shape: (b) => {
        const v = rec(b) ?? {};
        const body = rec(v.body);
        const text = str(body?.contentType)?.toLowerCase() === "html" ? htmlToText(str(body?.content) ?? "", 20_000) : plain(clip(str(body?.content) ?? "", 20_000));
        return { ...mailSummary(v), preview: undefined, to: arr(v.toRecipients).map(addr), cc: arr(v.ccRecipients).map(addr), text, attachments: arr(v.attachments).map((a) => ({ name: plain(String(rec(a)?.name ?? "")), type: rec(a)?.contentType, size: rec(a)?.size })) };
      },
      card: (r) =>
        card("Message", [
          message({ from: who(r?.from), to: arr(r?.to).map(who).filter(Boolean).join(", "), cc: arr(r?.cc).map(who).filter(Boolean).join(", "), date: dateText(r?.received), subject: r?.subject || "(no subject)", body: clip(str(r?.text) ?? "", 6000) }),
          arr(r?.attachments).length ? section("Attachments", [list(arr(r.attachments).map((a) => file({ name: a?.name, kind: [kindText(a?.type), sizeText(a?.size)].filter(Boolean).join(", ") })))]) : undefined,
          link("Open in Outlook", r?.link),
        ]),
    }),
    defineApiTool({
      name: "save_mail_draft",
      description: "Save a draft message in the person's Outlook. Nothing is sent. Returns the draft id.",
      risk: "act",
      scopes: [MAIL],
      input: z.object({ to: emailList().min(1), cc: emailList().optional(), subject, body: bodyText }),
      request: (i) => ({ method: "POST", path: `${M}/messages`, body: mailBody(i) }),
      summarize: (i) => `Save a draft to ${i.to.join(", ")}: "${i.subject}"`,
      shape: (b) => ({ draft_id: rec(b)?.id, link: rec(b)?.webLink }),
      preview: (i) => card("Save a draft", [message({ from: ME, to: names(i.to), cc: names(i.cc), subject: i.subject, body: i.body }), callout("info", "Nothing is sent", "The draft is saved in Outlook.")]),
    }),
    defineApiTool({
      name: "send_mail",
      description: "Send a new plain-text email from the person's Outlook. The person is asked to approve first.",
      risk: "message",
      scopes: [SEND],
      input: z.object({ to: emailList().min(1), cc: emailList().optional(), subject, body: bodyText }),
      request: (i) => ({ method: "POST", path: `${M}/sendMail`, body: { message: mailBody(i), saveToSentItems: true } }),
      summarize: (i) => `Send an email to ${i.to.join(", ")}${i.cc?.length ? ` (cc ${i.cc.join(", ")})` : ""}: "${i.subject}"`,
      shape: () => ({ sent: true }),
      preview: (i) => card("Send an email", [message({ from: ME, to: names(i.to), cc: names(i.cc), subject: i.subject, body: i.body })]),
    }),
    defineApiTool({
      name: "send_mail_draft",
      description: "Send a saved draft as it is. The person is asked to approve first.",
      risk: "message",
      scopes: [SEND],
      input: z.object({ draft_id: z.string().min(1).max(300) }),
      request: (i) => ({ method: "POST", path: `${M}/messages/${seg(i.draft_id)}/send` }),
      summarize: (i) => `Send the saved Outlook draft ${i.draft_id} (open it under Drafts to check it first)`,
      shape: () => ({ sent: true }),
      preview: (i) => card("Send a saved draft", [stat("Draft", i.draft_id), callout("warning", "The draft's text is not shown here", "This sends the draft exactly as it is saved in Outlook. Open it under Drafts to check who it goes to and what it says.")]),
    }),
    defineApiTool({
      name: "reply_to_mail",
      description: "Reply to a message in its conversation, to the sender or (reply_all) to everyone. The person is asked to approve first.",
      risk: "message",
      scopes: [SEND],
      input: z.object({ message_id: z.string().min(1).max(300), comment: bodyText, reply_all: z.boolean().default(false) }),
      request: (i) => ({ method: "POST", path: `${M}/messages/${seg(i.message_id)}/${i.reply_all ? "replyAll" : "reply"}`, body: { comment: i.comment } }),
      summarize: (i) => `Reply${i.reply_all ? " to everyone" : ""} to message ${i.message_id}`,
      shape: () => ({ sent: true }),
      preview: (i) => card(i.reply_all ? "Reply to everyone" : "Reply to an email", [stat("In reply to message", i.message_id), message({ from: ME, to: i.reply_all ? "Everyone on the original message" : "The sender of the original message", body: i.comment }), callout("warning", "The recipients are not shown here", "Outlook takes the addresses and the subject from the original message when this runs. Open that message to check who will get the reply.")]),
    }),
    defineApiTool({
      name: "list_calendar_events",
      description: "List calendar events between two times (recurring ones expanded), earliest first.",
      risk: "read",
      scopes: [CAL],
      input: z.object({ start: isoDateTime, end: isoDateTime, time_zone: timeZone.default("UTC").describe("Times in the answer use this zone."), max_results: z.number().int().min(1).max(50).default(25) }),
      request: (i) => ({ method: "GET", path: `${M}/calendarView`, query: { startDateTime: i.start, endDateTime: i.end, $top: i.max_results, $orderby: "start/dateTime", $select: "id,subject,start,end,isAllDay,location,organizer,bodyPreview,webLink,isCancelled" }, headers: { prefer: `outlook.timezone="${i.time_zone}"` } }),
      shape: (b) => ({ events: arr(rec(b)?.value).map((e) => ({ id: rec(e)?.id, title: plain(clip(str(rec(e)?.subject) ?? "", 300)), start: rec(rec(e)?.start)?.dateTime, end: rec(rec(e)?.end)?.dateTime, time_zone: rec(rec(e)?.start)?.timeZone, all_day: rec(e)?.isAllDay === true ? true : undefined, location: plain(String(rec(rec(e)?.location)?.displayName ?? "")) || undefined, organizer: addr(rec(e)?.organizer), preview: plain(clip(str(rec(e)?.bodyPreview) ?? "", 300)) || undefined, cancelled: rec(e)?.isCancelled === true ? true : undefined, link: rec(e)?.webLink })) }),
      card: (r) => {
        const events = arr(r?.events);
        return card(count(events.length, "event"), [events.length ? list(events.map((e) => event({ title: `${e?.cancelled ? "(cancelled) " : ""}${e?.title || "(no title)"}`, when: whenText(e?.start, e?.end, e?.time_zone, { allDay: e?.all_day === true }), where: e?.location, link: e?.link }))) : callout("info", "Nothing in this window")]);
      },
    }),
    defineApiTool({
      name: "create_calendar_event",
      description: "Create an event on the person's own calendar. It has no guests, so nobody is emailed.",
      risk: "act",
      scopes: [CAL],
      input: z.object({ title: z.string().min(1).max(300), start: z.string().max(40), end: z.string().max(40), time_zone: timeZone.default("UTC"), all_day: z.boolean().default(false).describe("With all_day, start and end are dates like 2026-12-31 (end is the day after the last day)."), description: z.string().max(5000).optional(), location: z.string().max(300).optional() }),
      request: (i) => {
        const ok = i.all_day ? isoDate.safeParse(i.start).success && isoDate.safeParse(i.end).success : isoDateTime.safeParse(i.start).success && isoDateTime.safeParse(i.end).success;
        if (!ok) throw new ConnectorError("input_invalid", "start and end must be valid dates or date-times.");
        const t = (v: string) => ({ dateTime: i.all_day ? `${v}T00:00:00` : v, timeZone: i.time_zone });
        return { method: "POST", path: `${M}/events`, body: { subject: i.title, start: t(i.start), end: t(i.end), isAllDay: i.all_day, ...(i.description ? { body: { contentType: "Text", content: i.description } } : {}), ...(i.location ? { location: { displayName: i.location } } : {}) } };
      },
      summarize: (i) => `Create the calendar event "${i.title}" starting ${i.start}`,
      shape: (b) => ({ id: rec(b)?.id, title: rec(b)?.subject, link: rec(b)?.webLink }),
      preview: (i) => card("Create an event", [event({ title: i.title, when: whenText(i.start, i.end, i.time_zone, { allDay: i.all_day }), where: i.location }), stat("Time zone", i.time_zone), i.description ? section("Description", [textBlock(i.description)]) : undefined, callout("info", "No guests", "It goes on your own calendar and nobody is emailed.")]),
    }),
    defineApiTool({
      name: "list_task_lists",
      description: "List the person's Microsoft To Do lists with their ids.",
      risk: "read",
      scopes: [TASKS],
      input: z.object({}),
      request: () => ({ method: "GET", path: `${M}/todo/lists`, query: { $top: 50 } }),
      shape: (b) => ({ lists: arr(rec(b)?.value).map((l) => ({ id: rec(l)?.id, name: plain(String(rec(l)?.displayName ?? "")), default: rec(l)?.wellknownListName === "defaultList" ? true : undefined })) }),
      card: (r) => {
        const lists = arr(r?.lists);
        return card(count(lists.length, "task list"), [list(lists.map((l) => item(l?.name || "(no name)", undefined, l?.default ? "default" : undefined)))]);
      },
    }),
    defineApiTool({
      name: "list_tasks",
      description: "List the tasks of a To Do list, open ones by default.",
      risk: "read",
      scopes: [TASKS],
      input: z.object({ list_id: z.string().min(1).max(300), include_completed: z.boolean().default(false), max_results: z.number().int().min(1).max(50).default(25) }),
      request: (i) => ({ method: "GET", path: `${M}/todo/lists/${seg(i.list_id)}/tasks`, query: { $top: i.max_results, ...(i.include_completed ? {} : { $filter: "status ne 'completed'" }) } }),
      shape: (b) => ({ tasks: arr(rec(b)?.value).map((t) => ({ id: rec(t)?.id, title: plain(clip(str(rec(t)?.title) ?? "", 300)), status: rec(t)?.status, importance: rec(t)?.importance, due: rec(rec(t)?.dueDateTime)?.dateTime, notes: plain(clip(str(rec(rec(t)?.body)?.content) ?? "", 500)) || undefined })) }),
      card: (r) => {
        const tasks = arr(r?.tasks);
        return card(count(tasks.length, "task"), [tasks.length ? list(tasks.map((t) => item(t?.title || "(no title)", t?.notes, [t?.status === "completed" ? "done" : "", t?.due ? `due ${dayOf(t.due)}` : "", t?.importance === "high" ? "important" : ""].filter(Boolean).join(", ")))) : callout("info", "No tasks here")]);
      },
    }),
    defineApiTool({
      name: "create_task",
      description: "Add a task to a To Do list.",
      risk: "act",
      scopes: [TASKS],
      input: z.object({ list_id: z.string().min(1).max(300), title: z.string().min(1).max(300), due_date: isoDate.optional(), notes: z.string().max(5000).optional(), importance: z.enum(["low", "normal", "high"]).default("normal") }),
      request: (i) => ({ method: "POST", path: `${M}/todo/lists/${seg(i.list_id)}/tasks`, body: { title: i.title, importance: i.importance, ...(i.notes ? { body: { content: i.notes, contentType: "text" } } : {}), ...(i.due_date ? { dueDateTime: { dateTime: `${i.due_date}T00:00:00`, timeZone: "UTC" } } : {}) } }),
      summarize: (i) => `Add the task "${i.title}" to a To Do list`,
      shape: (b) => ({ id: rec(b)?.id, title: rec(b)?.title }),
      preview: (i) => card("Add a task", [item(i.title, undefined, i.importance === "normal" ? undefined : `${i.importance} importance`), stat("To Do list", i.list_id), stat("Due", i.due_date ? dateText(i.due_date) : "No date"), stat("Importance", i.importance), i.notes ? section("Notes", [textBlock(i.notes)]) : undefined]),
    }),
  ],
};
