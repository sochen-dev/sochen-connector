/**
 * Google Calendar through the Calendar API v3 (https://developers.google.com/workspace/calendar/api/v3/reference).
 * Scopes: https://developers.google.com/workspace/calendar/api/auth
 *
 * calendar.events (sensitive, not restricted), calendar.calendarlist.readonly and calendar.freebusy.
 * Guests are never emailed by these tools (sendUpdates=none), which is why creating and changing events
 * is "act" and not "message". Sharing and calendar settings are not offered.
 */
import { z } from "zod";
import { arr, clip, plain, rec, str } from "../../api/shape.js";
import { defineApiTool, type ApiAppInput } from "../api.js";
import { emailAddress, googleAuth, isoDate, isoDateTime, seg, timeZone } from "../api-kit.js";
import { ConnectorError } from "../../types.js";

const EVENTS = "https://www.googleapis.com/auth/calendar.events";
const LIST = "https://www.googleapis.com/auth/calendar.calendarlist.readonly";
const BUSY = "https://www.googleapis.com/auth/calendar.freebusy";
const C = "/calendar/v3";

const calendarId = z.string().min(1).max(256).default("primary").describe('A calendar id from list_calendars, or "primary".');

function eventView(e: unknown) {
  const v = rec(e) ?? {};
  const when = (t: unknown) => str(rec(t)?.dateTime) ?? str(rec(t)?.date);
  return {
    id: v.id,
    title: plain(clip(str(v.summary) ?? "(no title)", 300)),
    start: when(v.start),
    end: when(v.end),
    all_day: rec(v.start)?.date !== undefined,
    location: v.location ? plain(clip(String(v.location), 300)) : undefined,
    description: v.description ? plain(clip(String(v.description), 1500)) : undefined,
    status: v.status,
    organizer: str(rec(v.organizer)?.email),
    guests: arr(v.attendees).slice(0, 30).map((a) => ({ email: rec(a)?.email, response: rec(a)?.responseStatus, you: rec(a)?.self === true ? true : undefined })),
    recurring: v.recurringEventId !== undefined ? true : undefined,
    link: v.htmlLink,
    video_call: str(v.hangoutLink),
  };
}

const when = z.object({
  start: z.string().max(40).describe("A date-time like 2026-12-31T15:00:00+05:30, or a date like 2026-12-31 for an all-day event."),
  end: z.string().max(40).describe("When it ends (for an all-day event, the day after the last day)."),
  time_zone: timeZone.optional().describe("IANA zone for start and end when they carry no offset."),
});
const whenBody = (i: { start?: string; end?: string; time_zone?: string }) => {
  const part = (v: string | undefined) => (v === undefined ? undefined : /^\d{4}-\d{2}-\d{2}$/.test(v) ? { date: v } : { dateTime: v, ...(i.time_zone ? { timeZone: i.time_zone } : {}) });
  return { start: part(i.start), end: part(i.end) };
};
const checkWhen = (v: string | undefined) => {
  if (v !== undefined && !isoDate.safeParse(v).success && !isoDateTime.safeParse(v).success) throw new ConnectorError("input_invalid", "start and end are dates (2026-12-31) or date-times (2026-12-31T15:00:00+05:30).");
};

export const googleCalendar: ApiAppInput = {
  kind: "api",
  id: "google-calendar",
  name: "Google Calendar",
  description: "Google Calendar: see calendars, find and read events, check free/busy, create, change and answer events. Guests are not emailed.",
  risk: "act",
  category: "calendar",
  homepage: "https://calendar.google.com",
  baseUrl: "https://www.googleapis.com",
  docs: "https://developers.google.com/workspace/calendar/api/v3/reference",
  auth: googleAuth([LIST, EVENTS, BUSY]),
  tools: [
    defineApiTool({
      name: "list_calendars",
      description: "List the calendars the person can see, with ids, names and the person's role on each.",
      risk: "read",
      scopes: [LIST],
      input: z.object({}),
      request: () => ({ method: "GET", path: `${C}/users/me/calendarList`, query: { maxResults: 100, fields: "items(id,summary,summaryOverride,primary,accessRole,timeZone)" } }),
      shape: (b) => ({ calendars: arr(rec(b)?.items).map((c) => ({ id: rec(c)?.id, name: plain(String(rec(c)?.summaryOverride ?? rec(c)?.summary ?? "")), primary: rec(c)?.primary === true ? true : undefined, role: rec(c)?.accessRole, time_zone: rec(c)?.timeZone })) }),
    }),
    defineApiTool({
      name: "list_events",
      description: "List events in a time window (recurring events are expanded), oldest first. Optionally search by words.",
      risk: "read",
      scopes: [EVENTS],
      input: z.object({
        calendar_id: calendarId,
        time_min: isoDateTime.optional().describe("Start of the window. Default: now."),
        time_max: isoDateTime.optional(),
        query: z.string().max(200).optional().describe("Words to look for in title, description, location and guests."),
        max_results: z.number().int().min(1).max(50).default(20),
        page_token: z.string().max(500).optional(),
      }),
      request: (i) => ({ method: "GET", path: `${C}/calendars/${seg(i.calendar_id)}/events`, query: { singleEvents: true, orderBy: "startTime", timeMin: i.time_min ?? new Date().toISOString(), timeMax: i.time_max, q: i.query, maxResults: i.max_results, pageToken: i.page_token } }),
      shape: (b) => ({ events: arr(rec(b)?.items).map(eventView), next_page_token: rec(b)?.nextPageToken }),
    }),
    defineApiTool({
      name: "get_event",
      description: "Read one event in full: times, location, description, guests and their answers.",
      risk: "read",
      scopes: [EVENTS],
      input: z.object({ calendar_id: calendarId, event_id: z.string().min(1).max(256) }),
      request: (i) => ({ method: "GET", path: `${C}/calendars/${seg(i.calendar_id)}/events/${seg(i.event_id)}` }),
      shape: (b) => eventView(b),
    }),
    defineApiTool({
      name: "check_availability",
      description: "Say when one or more calendars are busy between two times. Returns the busy periods only, not what the events are.",
      risk: "read",
      scopes: [BUSY],
      input: z.object({ time_min: isoDateTime, time_max: isoDateTime, calendar_ids: z.array(z.string().min(1).max(256)).min(1).max(20).default(["primary"]), time_zone: timeZone.optional() }),
      request: (i) => ({ method: "POST", path: `${C}/freeBusy`, body: { timeMin: i.time_min, timeMax: i.time_max, ...(i.time_zone ? { timeZone: i.time_zone } : {}), items: i.calendar_ids.map((id) => ({ id })) } }),
      shape: (b) => ({ calendars: Object.fromEntries(Object.entries(rec(rec(b)?.calendars) ?? {}).map(([id, c]) => [id, { busy: arr(rec(c)?.busy).map((x) => ({ start: rec(x)?.start, end: rec(x)?.end })), unreadable: arr(rec(c)?.errors).length > 0 ? true : undefined }])) }),
    }),
    defineApiTool({
      name: "create_event",
      description: "Create an event. Guests named here are added to the event but are NOT emailed an invitation by this tool.",
      risk: "act",
      scopes: [EVENTS],
      input: when.extend({ calendar_id: calendarId, title: z.string().min(1).max(300), description: z.string().max(5000).optional(), location: z.string().max(300).optional(), guests: z.array(emailAddress).max(30).optional() }),
      request: (i) => {
        checkWhen(i.start);
        checkWhen(i.end);
        const w = whenBody(i);
        return { method: "POST", path: `${C}/calendars/${seg(i.calendar_id)}/events`, query: { sendUpdates: "none" }, body: { summary: i.title, ...w, ...(i.description ? { description: i.description } : {}), ...(i.location ? { location: i.location } : {}), ...(i.guests?.length ? { attendees: i.guests.map((email) => ({ email })) } : {}) } };
      },
      summarize: (i) => `Create the event "${i.title}" starting ${i.start}${i.guests?.length ? ` with ${i.guests.length} guest(s) (not emailed)` : ""}`,
      shape: (b) => eventView(b),
    }),
    defineApiTool({
      name: "update_event",
      description: "Change an event: only the fields you give are changed. Guests are not emailed about the change. A guest list given here replaces the old one.",
      risk: "act",
      scopes: [EVENTS],
      input: z.object({
        calendar_id: calendarId,
        event_id: z.string().min(1).max(256),
        title: z.string().min(1).max(300).optional(),
        start: z.string().max(40).optional(),
        end: z.string().max(40).optional(),
        time_zone: timeZone.optional(),
        description: z.string().max(5000).optional(),
        location: z.string().max(300).optional(),
        guests: z.array(emailAddress).max(30).optional(),
      }),
      request: (i) => {
        checkWhen(i.start);
        checkWhen(i.end);
        const w = whenBody(i);
        return { method: "PATCH", path: `${C}/calendars/${seg(i.calendar_id)}/events/${seg(i.event_id)}`, query: { sendUpdates: "none" }, body: { ...(i.title ? { summary: i.title } : {}), ...(w.start ? { start: w.start } : {}), ...(w.end ? { end: w.end } : {}), ...(i.description !== undefined ? { description: i.description } : {}), ...(i.location !== undefined ? { location: i.location } : {}), ...(i.guests ? { attendees: i.guests.map((email) => ({ email })) } : {}) } };
      },
      summarize: (i) => `Change the event ${i.event_id}`,
      shape: (b) => eventView(b),
    }),
    defineApiTool({
      name: "respond_to_event",
      description: "Answer an invitation as the person: accepted, declined or tentative. The organiser is not emailed by this tool.",
      risk: "act",
      scopes: [EVENTS],
      input: z.object({ calendar_id: calendarId, event_id: z.string().min(1).max(256), response: z.enum(["accepted", "declined", "tentative"]) }),
      // Reads the guest list first: a patch replaces it, and only the person's own entry may change.
      request: (i) => ({ method: "GET", path: `${C}/calendars/${seg(i.calendar_id)}/events/${seg(i.event_id)}`, query: { fields: "attendees" } }),
      next: (first, i) => {
        const guests = arr(rec(first)?.attendees);
        if (!guests.some((a) => rec(a)?.self === true)) throw new ConnectorError("not_a_guest", "The person is not a guest of this event.");
        return { method: "PATCH", path: `${C}/calendars/${seg(i.calendar_id)}/events/${seg(i.event_id)}`, query: { sendUpdates: "none" }, body: { attendees: guests.map((a) => (rec(a)?.self === true ? { ...rec(a), responseStatus: i.response } : a)) } };
      },
      summarize: (i) => `Answer "${i.response}" to the event ${i.event_id}`,
      shape: (b) => eventView(b),
    }),
  ],
};
