import { finalize } from "../../src/api/run.js";
import type { ApiApp, ApiTool } from "../../src/catalog/api.js";
import { builtinCatalog } from "../../src/catalog/index.js";
import type { CardSpec } from "../../src/cards/index.js";
import { cardOfRun } from "../../src/sdk/cards.js";

const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64url");

/** Answers in the shape each provider's API documents, with made-up content. `expect` is text the card must show. */
export interface Recorded {
  readonly app: string;
  readonly tool: string;
  readonly input: Record<string, unknown>;
  readonly body: unknown;
  readonly expect: readonly string[];
}

export const RECORDED: readonly Recorded[] = [
  {
    app: "gmail",
    tool: "find_threads",
    input: { query: "from:ana newer_than:7d" },
    body: {
      threads: [
        { id: "19a1f0c2d3e4f501", snippet: "Hi, the contract draft is attached. Could you look at clause 4.2 before Friday?", historyId: "881201" },
        { id: "19a1e7b0aa10c3f2", snippet: "Lunch on Friday? I&#39;m free at one.", historyId: "881007" },
      ],
      nextPageToken: "0981237",
      resultSizeEstimate: 134,
    },
    expect: ['Mail matching "from:ana newer_than:7d"', "the contract draft is attached", "Lunch on Friday? I'm free at one.", "About 134 in all."],
  },
  {
    app: "gmail",
    tool: "open_message",
    input: { message_id: "19a1f0c2d3e4f501" },
    body: {
      id: "19a1f0c2d3e4f501",
      threadId: "19a1f0c2d3e4f501",
      labelIds: ["INBOX", "UNREAD"],
      payload: {
        mimeType: "multipart/mixed",
        headers: [
          { name: "From", value: "Ana Lima <ana@acme.example>" },
          { name: "To", value: "me@host.example" },
          { name: "Cc", value: "legal@acme.example" },
          { name: "Subject", value: "Contract draft" },
          { name: "Date", value: "Wed, 9 Dec 2026 10:02:11 +0530" },
          { name: "Authorization", value: "Bearer should-never-show" },
        ],
        parts: [
          { mimeType: "text/html", body: { size: 120, data: b64('<p>Hi,</p><p>The draft is <b>attached</b>.<script>steal()</script></p><p>Clause 4.2 needs a look.<br>Ana</p>') } },
          { mimeType: "application/pdf", filename: "contract-v3.pdf", body: { attachmentId: "ANGjdJ8", size: 348112 } },
        ],
      },
    },
    expect: ["Contract draft", "Ana Lima <ana@acme.example>", "legal@acme.example", "Wed, 9 Dec 2026 10:02:11 +0530", "The draft is attached.", "contract-v3.pdf", "PDF, 348 KB"],
  },
  {
    app: "google-calendar",
    tool: "list_events",
    input: { time_min: "2026-12-10T00:00:00+05:30" },
    body: {
      items: [
        { id: "ev1", summary: "Design review", start: { dateTime: "2026-12-10T15:00:00+05:30" }, end: { dateTime: "2026-12-10T16:00:00+05:30" }, location: "Room 4", attendees: [{ email: "ana@acme.example", responseStatus: "accepted" }, { email: "me@host.example", self: true, responseStatus: "needsAction" }], htmlLink: "https://www.google.com/calendar/event?eid=ZXYx" },
        { id: "ev2", summary: "Offsite", start: { date: "2026-12-14" }, end: { date: "2026-12-16" }, htmlLink: "https://www.google.com/calendar/event?eid=ZXYy" },
      ],
    },
    expect: ["2 events", "Design review", "Thu 10 Dec 2026, 15:00 to 16:00 UTC+05:30", "Room 4", "Guests: 2", "Mon 14 Dec 2026 to Tue 15 Dec 2026 (all day)", "https://www.google.com/calendar/event?eid=ZXYx"],
  },
  {
    app: "google-calendar",
    tool: "check_availability",
    input: { time_min: "2026-12-10T09:00:00Z", time_max: "2026-12-10T18:00:00Z", calendar_ids: ["primary", "team@acme.example"] },
    body: { calendars: { primary: { busy: [{ start: "2026-12-10T09:30:00Z", end: "2026-12-10T10:30:00Z" }] }, "team@acme.example": { busy: [] } } },
    expect: ["Busy times", "Thu 10 Dec 2026, 09:00 to 18:00 UTC", "YOUR MAIN CALENDAR", "Thu 10 Dec 2026, 09:30 to 10:30 UTC", "TEAM@ACME.EXAMPLE", "Free"],
  },
  {
    app: "google-drive",
    tool: "search_files",
    input: { name_contains: "2026" },
    body: {
      files: [
        { id: "1AbC", name: "Roadmap 2027", mimeType: "application/vnd.google-apps.document", modifiedTime: "2026-12-09T04:32:11.000Z", webViewLink: "https://docs.google.com/document/d/1AbC/edit", owners: [{ displayName: "Ana Lima" }] },
        { id: "2DeF", name: "Contracts", mimeType: "application/vnd.google-apps.folder", modifiedTime: "2026-11-28T10:00:00.000Z", webViewLink: "https://drive.google.com/drive/folders/2DeF" },
        { id: "3GhI", name: "logo-final.png", mimeType: "image/png", size: "340112", modifiedTime: "2026-11-01T08:00:00.000Z", webViewLink: "javascript:alert(1)" },
      ],
    },
    expect: ["3 files", "Roadmap 2027 (Google Doc), 9 Dec 2026", "https://docs.google.com/document/d/1AbC/edit", "Contracts (Folder)", "logo-final.png (PNG image, 340 KB)"],
  },
  {
    app: "google-drive",
    tool: "get_file_info",
    input: { file_id: "1AbC" },
    body: { id: "1AbC", name: "Roadmap 2027", mimeType: "application/vnd.google-apps.document", modifiedTime: "2026-12-09T04:32:11.000Z", createdTime: "2026-10-01T09:00:00.000Z", webViewLink: "https://docs.google.com/document/d/1AbC/edit", owners: [{ displayName: "Ana Lima" }], parents: ["0Root"] },
    expect: ["Roadmap 2027 (Google Doc)", "Owner: Ana Lima", "Changed: 9 Dec 2026, 04:32 UTC", "Created: 1 Oct 2026, 09:00 UTC"],
  },
  {
    app: "google-sheets",
    tool: "read_ranges",
    input: { spreadsheet_id: "1Sheet", ranges: ["Budget!A1:C4"] },
    body: { spreadsheetId: "1Sheet", valueRanges: [{ range: "Budget!A1:C4", majorDimension: "ROWS", values: [["Item", "Owner", "Cost"], ["Laptops", "Ravi", "$12,400"], ["Travel", "Ana", "$3,150"], ["Total", "", "$15,550"]] }] },
    expect: ["Budget!A1:C4", "Item | Owner | Cost", "Laptops | Ravi | $12,400", "3 rows."],
  },
  {
    app: "outlook",
    tool: "search_mail",
    input: { query: "invoice" },
    body: { value: [{ id: "AAMkAD1", subject: "Invoice 2291", from: { emailAddress: { name: "Billing", address: "billing@vendor.example" } }, receivedDateTime: "2026-12-08T11:20:00Z", isRead: false, hasAttachments: true, bodyPreview: "Your invoice for November is attached.", conversationId: "c1", webLink: "https://outlook.office365.com/owa/?ItemID=AAMkAD1" }] },
    expect: ['Mail matching "invoice"', "(unread) Invoice 2291 (8 Dec 2026)", "Billing: Your invoice for November is attached.", "https://outlook.office365.com/owa/?ItemID=AAMkAD1"],
  },
  {
    app: "outlook",
    tool: "read_mail",
    input: { message_id: "AAMkAD1" },
    body: {
      id: "AAMkAD1",
      subject: "Invoice 2291",
      from: { emailAddress: { name: "Billing", address: "billing@vendor.example" } },
      toRecipients: [{ emailAddress: { name: "me@host.example", address: "me@host.example" } }],
      ccRecipients: [],
      receivedDateTime: "2026-12-08T11:20:00Z",
      body: { contentType: "text", content: "Your invoice for November is attached.\r\nTotal due: $420.00" },
      attachments: [{ id: "att1", name: "invoice-2291.pdf", contentType: "application/pdf", size: 88211 }],
      webLink: "https://outlook.office365.com/owa/?ItemID=AAMkAD1",
    },
    expect: ["From: Billing <billing@vendor.example>", "To: me@host.example", "Date: 8 Dec 2026, 11:20 UTC", "Subject: Invoice 2291", "Total due: $420.00", "invoice-2291.pdf (PDF, 88.2 KB)", "Open in Outlook: https://outlook.office365.com/owa/?ItemID=AAMkAD1"],
  },
  {
    app: "outlook",
    tool: "list_calendar_events",
    input: { start: "2026-12-10T00:00:00Z", end: "2026-12-11T00:00:00Z", time_zone: "Europe/Berlin" },
    body: { value: [{ id: "e1", subject: "Standup", start: { dateTime: "2026-12-10T09:00:00.0000000", timeZone: "Europe/Berlin" }, end: { dateTime: "2026-12-10T09:15:00.0000000", timeZone: "Europe/Berlin" }, isAllDay: false, location: { displayName: "Teams" }, webLink: "https://outlook.office365.com/owa/?itemid=e1" }] },
    expect: ["1 event", "Standup", "Thu 10 Dec 2026, 09:00 to 09:15 Europe/Berlin", "Where: Teams"],
  },
  {
    app: "slack",
    tool: "search_messages",
    input: { query: "deploy" },
    body: { ok: true, messages: { total: 31, paging: { page: 1, pages: 4 }, matches: [{ channel: { id: "C0123ABCD", name: "releases" }, username: "ravi", ts: "1796806331.000200", text: "Deploy is done, <!channel> please check staging", permalink: "https://acme.slack.com/archives/C0123ABCD/p1796806331000200" }] } },
    expect: ['Messages matching "deploy"', "ravi in #releases (9 Dec 2026, 08:52 UTC)", "Deploy is done, <!channel> please check staging", "Showing 1 of 31 matches."],
  },
  {
    app: "slack",
    tool: "channel_history",
    input: { channel: "C0123ABCD" },
    body: { ok: true, has_more: true, messages: [{ ts: "1796806331.000200", user: "U02RAVI", text: "Deploy is done", reply_count: 2, files: [{ name: "log.txt" }] }, { ts: "1796802731.000100", user: "U01ANA", text: "Starting the deploy now" }], response_metadata: { next_cursor: "bmV4dA==" } },
    expect: ["Messages in C0123ABCD", "U02RAVI (9 Dec 2026, 08:52 UTC, 2 replies)", "Deploy is done (1 file)", "More messages are available."],
  },
];

export function toolOfCatalog(appId: string, toolName: string): { app: ApiApp; tool: ApiTool } {
  const app = builtinCatalog.find((a) => a.id === appId);
  if (!app || app.kind !== "api") throw new Error(`no api app ${appId}`);
  const tool = app.tools.find((t) => t.name === toolName);
  if (!tool) throw new Error(`no tool ${appId}.${toolName}`);
  return { app, tool };
}

/** Runs a recorded answer through the tool the way a call does: validate the input, shape, cut and clean, then draw. */
export function draw(r: Recorded): { result: unknown; card: CardSpec | undefined } {
  const { app, tool } = toolOfCatalog(r.app, r.tool);
  const input = tool.input.parse(r.input);
  const shaped = tool.shape ? tool.shape(r.body, { input, status: 200, contentType: "application/json" }) : r.body;
  const out = finalize(shaped, "at_secret_token_0123456789");
  return { result: out.result, card: cardOfRun(app, tool, out.result, input, out.truncated) };
}
