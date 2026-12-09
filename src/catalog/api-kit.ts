import { z } from "zod";
import { encodeBase64Url } from "../api/shape.js";
import type { OAuth2Auth } from "./api.js";

/** Building blocks the API app files share. Not part of the public API. */

/** A path segment: every character that could change the path is encoded. */
export const seg = (s: string) => encodeURIComponent(s);

const headerSafe = (s: string) => !/[\r\n]/.test(s);

export const googleAuth = (scopes: readonly string[]): OAuth2Auth => ({
  type: "oauth2",
  provider: "google",
  authorizationEndpoint: "https://accounts.google.com/o/oauth2/v2/auth",
  tokenEndpoint: "https://oauth2.googleapis.com/token",
  revocationEndpoint: "https://oauth2.googleapis.com/revoke",
  scopes,
  pkce: true,
  // offline_access for a refresh token; consent so Google returns one on every sign-in.
  extraAuthParams: { access_type: "offline", prompt: "consent" },
  clientFrom: "host",
});

/** Microsoft identity platform v2, any account type. Microsoft has no token revocation endpoint for this flow. */
export const microsoftAuth = (scopes: readonly string[]): OAuth2Auth => ({
  type: "oauth2",
  provider: "microsoft",
  authorizationEndpoint: "https://login.microsoftonline.com/common/oauth2/v2.0/authorize",
  tokenEndpoint: "https://login.microsoftonline.com/common/oauth2/v2.0/token",
  scopes,
  pkce: true,
  clientFrom: "host",
});

/**
 * Slack: the person's own token (`user_scope`). Slack's PKCE needs a setting turned on in every Slack app
 * and drops the client secret, so these apps sign in with state and the secret instead.
 */
export const slackAuth = (scopes: readonly string[]): OAuth2Auth => ({
  type: "oauth2",
  provider: "slack",
  authorizationEndpoint: "https://slack.com/oauth/v2/authorize",
  tokenEndpoint: "https://slack.com/api/oauth.v2.access",
  revocationEndpoint: "https://slack.com/api/auth.revoke",
  scopes,
  pkce: false,
  clientFrom: "host",
  style: "slack",
});

/** One email address, nothing else: no display name, no line breaks. */
export const emailAddress = z.string().max(254).refine((s) => /^[^\s@<>",;]+@[^\s@<>",;]+\.[^\s@<>",;]+$/.test(s), "an email address like name@example.com");
export const emailList = (max = 50) => z.array(emailAddress).max(max);

const wrap76 = (b64: string) => b64.replace(/.{1,76}/g, "$&\r\n").trimEnd();
const encodedWord = (s: string) => (/^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${Buffer.from(s, "utf8").toString("base64")}?=`);

export interface MimeParts {
  readonly to: readonly string[];
  readonly cc?: readonly string[];
  readonly bcc?: readonly string[];
  readonly subject: string;
  readonly body: string;
  readonly inReplyTo?: string;
  readonly references?: string;
}

/** A plain-text email as RFC 5322 text, base64url encoded for the Gmail API. Header values can't carry line breaks. */
export function gmailRaw(m: MimeParts): string {
  for (const v of [m.subject, m.inReplyTo ?? "", m.references ?? "", ...m.to, ...(m.cc ?? []), ...(m.bcc ?? [])]) if (!headerSafe(v)) throw new Error("header_injection");
  const lines = [
    ...(m.to.length ? [`To: ${m.to.join(", ")}`] : []),
    ...(m.cc?.length ? [`Cc: ${m.cc.join(", ")}`] : []),
    ...(m.bcc?.length ? [`Bcc: ${m.bcc.join(", ")}`] : []),
    `Subject: ${encodedWord(m.subject)}`,
    ...(m.inReplyTo ? [`In-Reply-To: ${m.inReplyTo}`] : []),
    ...(m.references ? [`References: ${m.references}`] : []),
    "MIME-Version: 1.0",
    'Content-Type: text/plain; charset="UTF-8"',
    "Content-Transfer-Encoding: base64",
    "",
    wrap76(Buffer.from(m.body.replace(/\r?\n/g, "\r\n"), "utf8").toString("base64")),
  ];
  return encodeBase64Url(lines.join("\r\n"));
}

/** A multipart/related body for the Drive upload endpoint: JSON metadata, then the content. The boundary never occurs in either part. */
export function multipartRelated(metadata: unknown, content: string, contentType: string): { contentType: string; data: string } {
  const meta = JSON.stringify(metadata);
  let boundary = "sochen_connector_part";
  for (let i = 0; meta.includes(boundary) || content.includes(boundary); i += 1) boundary = `sochen_connector_part_${i}`;
  const data = `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n--${boundary}\r\nContent-Type: ${contentType}; charset=UTF-8\r\n\r\n${content}\r\n--${boundary}--`;
  return { contentType: `multipart/related; boundary=${boundary}`, data };
}

/** A value for a Drive search query, quoted and escaped. */
export const driveQuoted = (s: string) => `'${s.split("\\").join("\\\\").split("'").join("\\'")}'`;

/** Dates and times as the providers read them. */
export const isoDateTime = z.string().max(40).refine((s) => !Number.isNaN(Date.parse(s)) && /^\d{4}-\d{2}-\d{2}T/.test(s), "an RFC 3339 date and time such as 2026-12-31T15:00:00+05:30 (or without an offset when a time zone is given)");
export const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "a date such as 2026-12-31");
export const timeZone = z.string().regex(/^[A-Za-z_]+(?:\/[A-Za-z0-9_+-]+){0,2}$/, "an IANA time zone such as Asia/Kolkata").max(64);
