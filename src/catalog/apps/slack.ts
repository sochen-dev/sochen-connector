/**
 * Slack through the Web API (https://docs.slack.dev/apis/web-api/ and https://docs.slack.dev/reference/methods).
 * OAuth: https://docs.slack.dev/authentication/installing-with-oauth
 * Scopes: https://docs.slack.dev/reference/scopes
 *
 * The person's own user token (user scopes), because message search is only available to user tokens and
 * because everything then happens as that person. Slack apps are installed per workspace: a host that
 * offers this to many workspaces needs its Slack app distributed (and, to be listed publicly, reviewed by
 * Slack); a person using their own Slack app in their own workspace does not.
 *
 * Deliberately not offered: deleting or editing messages, file uploads, channel creation, joining or
 * archiving, and every admin method.
 */
import { z } from "zod";
import { arr, clip, plain, rec, str } from "../../api/shape.js";
import { defineApiTool, type ApiAppInput } from "../api.js";
import { slackAuth } from "../api-kit.js";
import { callout, card, item, list, message, stat } from "../../cards/spec.js";
import { count, textBlock, unixText } from "../../cards/kit.js";

const channel = z.string().regex(/^[CDG][A-Z0-9]{2,30}$/, "a channel id such as C0123ABCD (see list_channels)");
const ts = z.string().regex(/^\d{10}\.\d{1,6}$/, "a Slack timestamp such as 1767225600.000200");
const cursor = z.string().max(500).optional();

const messageView = (m: unknown) => {
  const v = rec(m) ?? {};
  return { ts: v.ts, user: v.user ?? v.username, text: plain(clip(str(v.text) ?? "", 1500)), thread_ts: v.thread_ts, replies: v.reply_count, reactions: arr(v.reactions).slice(0, 8).map((r) => ({ name: rec(r)?.name, count: rec(r)?.count })), files: arr(v.files).slice(0, 5).map((f) => plain(String(rec(f)?.name ?? ""))) };
};
const next = (b: unknown) => str(rec(rec(b)?.response_metadata)?.next_cursor) || undefined;
const AUTH_ERRORS = new Set(["invalid_auth", "not_authed", "token_expired", "token_revoked", "account_inactive"]);

const ME = "You, in Slack";
const row = (m: any) => item(m?.user || "Someone", [m?.text, arr(m?.files).length ? `(${arr(m.files).length} file${arr(m.files).length === 1 ? "" : "s"})` : ""].filter(Boolean).join(" "), [unixText(m?.ts), typeof m?.replies === "number" && m.replies > 0 ? `${m.replies} repl${m.replies === 1 ? "y" : "ies"}` : ""].filter(Boolean).join(", "));
const messagesCard = (title: string, r: any) => card(title, [arr(r?.messages).length ? list(arr(r.messages).map(row), r?.has_more ? "More messages are available." : undefined) : callout("info", "No messages here")]);

export const slack: ApiAppInput = {
  kind: "api",
  id: "slack",
  name: "Slack",
  description: "Slack: search messages, read channels and threads, list channels and people, post and schedule messages, react and set reminders. Posting always asks the person first.",
  risk: "message",
  category: "chat",
  homepage: "https://slack.com",
  baseUrl: "https://slack.com",
  docs: "https://docs.slack.dev/reference/methods",
  auth: slackAuth(["search:read", "channels:read", "groups:read", "im:read", "mpim:read", "channels:history", "groups:history", "im:history", "mpim:history", "users:read", "chat:write", "reactions:write", "reminders:write"]),
  // Slack answers errors with 200 and { ok: false, error }.
  errorCode: (_status, body) => (rec(body)?.ok === false ? (str(rec(body)?.error) ?? "slack_error") : undefined),
  authFailed: (status, body) => status === 401 || (rec(body)?.ok === false && AUTH_ERRORS.has(String(rec(body)?.error))),
  tools: [
    defineApiTool({
      name: "search_messages",
      description: "Search messages the person can see across the workspace. Supports Slack search words such as 'in:#general from:@ana before:2026-12-01'.",
      risk: "read",
      scopes: ["search:read"],
      input: z.object({ query: z.string().min(1).max(500), count: z.number().int().min(1).max(20).default(10), page: z.number().int().min(1).max(20).default(1), sort: z.enum(["score", "timestamp"]).default("score") }),
      request: (i) => ({ method: "GET", path: "/api/search.messages", query: { query: i.query, count: i.count, page: i.page, sort: i.sort, sort_dir: "desc" } }),
      shape: (b) => {
        const m = rec(rec(b)?.messages);
        return { total: m?.total, page: rec(m?.paging)?.page, pages: rec(m?.paging)?.pages, matches: arr(m?.matches).map((x) => ({ channel: { id: rec(rec(x)?.channel)?.id, name: rec(rec(x)?.channel)?.name }, user: rec(x)?.username, ts: rec(x)?.ts, text: plain(clip(str(rec(x)?.text) ?? "", 800)), link: rec(x)?.permalink })) };
      },
      card: (r, i) => {
        const matches = arr(r?.matches);
        const note = typeof r?.total === "number" && r.total > matches.length ? `Showing ${matches.length} of ${r.total} matches.` : undefined;
        return card(`Messages matching "${clip(i.query, 80)}"`, [matches.length ? list(matches.map((m) => item([m?.user, m?.channel?.name ? `#${m.channel.name}` : ""].filter(Boolean).join(" in ") || "Message", m?.text, unixText(m?.ts), m?.link)), note) : callout("info", "Nothing found", "No message matches.")]);
      },
    }),
    defineApiTool({
      name: "channel_history",
      description: "Read recent messages of a channel or conversation, newest first. Use oldest/latest (Slack timestamps) to window it.",
      risk: "read",
      scopes: ["channels:history", "groups:history", "im:history", "mpim:history"],
      input: z.object({ channel, limit: z.number().int().min(1).max(50).default(20), oldest: ts.optional(), latest: ts.optional(), cursor }),
      request: (i) => ({ method: "GET", path: "/api/conversations.history", query: { channel: i.channel, limit: i.limit, oldest: i.oldest, latest: i.latest, cursor: i.cursor } }),
      shape: (b) => ({ messages: arr(rec(b)?.messages).map(messageView), has_more: rec(b)?.has_more === true, next_cursor: next(b) }),
      card: (r, i) => messagesCard(`Messages in ${i.channel}`, r),
    }),
    defineApiTool({
      name: "thread_replies",
      description: "Read a thread: the parent message and its replies, oldest first.",
      risk: "read",
      scopes: ["channels:history", "groups:history", "im:history", "mpim:history"],
      input: z.object({ channel, thread_ts: ts, limit: z.number().int().min(1).max(50).default(30), cursor }),
      request: (i) => ({ method: "GET", path: "/api/conversations.replies", query: { channel: i.channel, ts: i.thread_ts, limit: i.limit, cursor: i.cursor } }),
      shape: (b) => ({ messages: arr(rec(b)?.messages).map(messageView), has_more: rec(b)?.has_more === true, next_cursor: next(b) }),
      card: (r, i) => messagesCard(`Thread in ${i.channel}`, r),
    }),
    defineApiTool({
      name: "list_channels",
      description: "List channels and conversations the person is in or can see, with ids. Types: public_channel, private_channel, mpim (group DM), im (direct message).",
      risk: "read",
      scopes: ["channels:read", "groups:read", "im:read", "mpim:read"],
      input: z.object({ types: z.array(z.enum(["public_channel", "private_channel", "mpim", "im"])).min(1).max(4).default(["public_channel", "private_channel"]), limit: z.number().int().min(1).max(200).default(100), cursor }),
      request: (i) => ({ method: "GET", path: "/api/conversations.list", query: { types: i.types.join(","), limit: i.limit, cursor: i.cursor, exclude_archived: true } }),
      shape: (b) => ({ channels: arr(rec(b)?.channels).map((c) => ({ id: rec(c)?.id, name: rec(c)?.name ? plain(String(rec(c)?.name)) : undefined, kind: rec(c)?.is_im ? "im" : rec(c)?.is_mpim ? "mpim" : rec(c)?.is_private ? "private" : "public", user: rec(c)?.user, members: rec(c)?.num_members, topic: plain(clip(String(rec(rec(c)?.topic)?.value ?? ""), 200)) || undefined })), next_cursor: next(b) }),
      card: (r) => {
        const channels = arr(r?.channels);
        const kind = (c: any) => (c?.kind === "im" ? "direct message" : c?.kind === "mpim" ? "group message" : c?.kind);
        return card(count(channels.length, "conversation"), [list(channels.slice(0, 60).map((c) => item(c?.name ? `#${c.name}` : c?.id, c?.topic, [kind(c), typeof c?.members === "number" ? count(c.members, "member") : ""].filter(Boolean).join(", "))), channels.length > 60 || r?.next_cursor ? `Showing ${Math.min(60, channels.length)}. More are available.` : undefined)]);
      },
    }),
    defineApiTool({
      name: "list_users",
      description: "List the workspace's people: id, handle, real name, title and time zone. Use it to turn a name into the id used in messages.",
      risk: "read",
      scopes: ["users:read"],
      input: z.object({ limit: z.number().int().min(1).max(200).default(100), cursor }),
      request: (i) => ({ method: "GET", path: "/api/users.list", query: { limit: i.limit, cursor: i.cursor } }),
      shape: (b) => ({ users: arr(rec(b)?.members).filter((u) => rec(u)?.deleted !== true).map((u) => ({ id: rec(u)?.id, handle: rec(u)?.name, name: plain(String(rec(u)?.real_name ?? "")), title: plain(String(rec(rec(u)?.profile)?.title ?? "")) || undefined, bot: rec(u)?.is_bot === true ? true : undefined, time_zone: rec(u)?.tz })), next_cursor: next(b) }),
      card: (r) => {
        const users = arr(r?.users);
        return card(count(users.length, "person", "people"), [list(users.slice(0, 60).map((u) => item(u?.name || u?.handle || u?.id, u?.title, [u?.handle ? `@${u.handle}` : "", u?.bot ? "bot" : ""].filter(Boolean).join(", "))), users.length > 60 || r?.next_cursor ? `Showing ${Math.min(60, users.length)}. More are available.` : undefined)]);
      },
    }),
    defineApiTool({
      name: "post_message",
      description: "Post a message as the person, in a channel or conversation, or as a reply in a thread. The person is asked to approve first.",
      risk: "message",
      scopes: ["chat:write"],
      input: z.object({ channel, text: z.string().min(1).max(20_000), thread_ts: ts.optional() }),
      request: (i) => ({ method: "POST", path: "/api/chat.postMessage", body: { channel: i.channel, text: i.text, ...(i.thread_ts ? { thread_ts: i.thread_ts } : {}), link_names: false } }),
      summarize: (i) => `Post in Slack ${i.channel}${i.thread_ts ? " (in a thread)" : ""}: "${clip(i.text, 160)}"`,
      shape: (b) => ({ posted: true, channel: rec(b)?.channel, ts: rec(b)?.ts }),
      preview: (i) => card(i.thread_ts ? "Reply in a Slack thread" : "Post a Slack message", [message({ from: ME, to: i.channel, body: i.text }), i.thread_ts ? stat("In the thread started", `${unixText(i.thread_ts)} (${i.thread_ts})`) : undefined, callout("info", "Posted as you")]),
    }),
    defineApiTool({
      name: "schedule_message",
      description: "Schedule a message to be posted later as the person. post_at is a Unix time in seconds, in the future and within 120 days. The person is asked to approve first.",
      risk: "message",
      scopes: ["chat:write"],
      input: z.object({ channel, text: z.string().min(1).max(20_000), post_at: z.number().int().min(1_000_000_000).max(4_000_000_000), thread_ts: ts.optional() }),
      request: (i) => ({ method: "POST", path: "/api/chat.scheduleMessage", body: { channel: i.channel, text: i.text, post_at: i.post_at, ...(i.thread_ts ? { thread_ts: i.thread_ts } : {}), link_names: false } }),
      summarize: (i) => `Schedule a Slack message to ${i.channel} for ${new Date(i.post_at * 1000).toISOString()}: "${clip(i.text, 160)}"`,
      shape: (b) => ({ scheduled: true, scheduled_message_id: rec(b)?.scheduled_message_id, post_at: rec(b)?.post_at }),
      preview: (i) => card("Schedule a Slack message", [stat("Posts at", unixText(i.post_at)), message({ from: ME, to: i.channel, body: i.text }), i.thread_ts ? stat("In the thread started", `${unixText(i.thread_ts)} (${i.thread_ts})`) : undefined, callout("info", "Posted as you, at that time")]),
    }),
    defineApiTool({
      name: "add_reaction",
      description: "React to a message with an emoji, as the person.",
      risk: "act",
      scopes: ["reactions:write"],
      input: z.object({ channel, message_ts: ts, emoji: z.string().regex(/^[a-z0-9_+-]{1,100}$/, "an emoji name without colons, like thumbsup") }),
      request: (i) => ({ method: "POST", path: "/api/reactions.add", body: { channel: i.channel, timestamp: i.message_ts, name: i.emoji } }),
      summarize: (i) => `React :${i.emoji}: to a message in ${i.channel}`,
      shape: () => ({ reacted: true }),
      preview: (i) => card("React to a Slack message", [stat("Emoji", `:${i.emoji}:`), stat("Channel", i.channel), stat("Message sent", `${unixText(i.message_ts)} (${i.message_ts})`)]),
    }),
    defineApiTool({
      name: "create_reminder",
      description: "Set a Slack reminder for the person themselves. `when` is a Unix time in seconds, or words like 'in 15 minutes' or 'tomorrow at 9am'.",
      risk: "act",
      scopes: ["reminders:write"],
      input: z.object({ text: z.string().min(1).max(500), when: z.union([z.number().int().min(1_000_000_000).max(4_000_000_000), z.string().min(1).max(100)]) }),
      request: (i) => ({ method: "POST", path: "/api/reminders.add", body: { text: i.text, time: i.when } }),
      summarize: (i) => `Set a Slack reminder "${clip(i.text, 120)}"`,
      shape: (b) => ({ created: true, reminder_id: rec(rec(b)?.reminder)?.id }),
      preview: (i) => card("Set a Slack reminder", [stat("When", typeof i.when === "number" ? unixText(i.when) : i.when), textBlock(i.text), callout("info", "Only you are reminded")]),
    }),
  ],
};
