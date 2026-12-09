import type { ApiApp, ApiRequest, ApiTool, QueryValue } from "../catalog/api.js";
import { ConnectorError } from "../types.js";
import { clip, rec, str } from "./shape.js";

/** What a tool's answer may be, in characters of JSON, before the library cuts it. Shapers should already be well under this. */
export const MAX_RESULT_CHARS = 60_000;
/** Text answers (an exported document, a file's text) are cut to this. */
export const MAX_TEXT_CHARS = 40_000;

const ALLOWED_HEADERS = new Set(["range", "prefer"]);

/**
 * Turns a tool's request into a URL and init, and refuses anything that would leave the app's pinned
 * origin (or its listed extra origins). The builder can't choose a host: `path` is resolved against
 * an origin, and what results must still be on that origin, over https, without credentials.
 */
export function resolveRequest(app: ApiApp, req: ApiRequest, allowInsecureLocalhost: boolean): { url: URL; method: string; headers: Record<string, string>; body: string | undefined } {
  const refuse = (code: string): never => {
    throw new ConnectorError(code, "This tool tried to send a request it is not allowed to.");
  };
  if (!req || typeof req !== "object" || typeof req.path !== "string") return refuse("request_invalid");
  if (!["GET", "POST", "PUT", "PATCH", "DELETE"].includes(req.method)) return refuse("request_invalid");
  const own = new URL(app.baseUrl).origin;
  const origin = req.origin === undefined ? own : new URL(req.origin).origin;
  if (origin !== own && !app.extraOrigins.includes(origin)) return refuse("origin_not_allowed");
  // The path is only a path: it starts with one slash, and has nothing that could be read as a host or a different scheme.
  if (!req.path.startsWith("/") || req.path.startsWith("//") || /[\x00-\x1f\x7f\s]/.test(req.path) || req.path.includes(String.fromCharCode(92)) || req.path.includes("://")) return refuse("origin_not_allowed");
  const url = new URL(req.path, origin);
  const local = allowInsecureLocalhost && url.protocol === "http:";
  if (url.origin !== origin || (url.protocol !== "https:" && !local) || url.username || url.password || url.hash) return refuse("origin_not_allowed");
  if (url.search) return refuse("request_invalid"); // parameters go in `query`, where they are encoded
  for (const [k, v] of Object.entries(req.query ?? {})) {
    for (const one of (Array.isArray(v) ? v : [v]) as QueryValue[]) {
      if (one === undefined) continue;
      url.searchParams.append(k, String(one));
    }
  }
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(req.headers ?? {})) {
    if (!ALLOWED_HEADERS.has(k.toLowerCase()) || /[\r\n]/.test(v)) return refuse("request_invalid");
    headers[k.toLowerCase()] = v;
  }
  if (req.body !== undefined && req.raw !== undefined) return refuse("request_invalid");
  let body: string | undefined;
  if (req.raw) {
    if (!/^[\w!#$&^.+-]+\/[\w!#$&^.+-]+(;[^\r\n]*)?$/.test(req.raw.contentType)) return refuse("request_invalid");
    headers["content-type"] = req.raw.contentType;
    body = req.raw.data;
  } else if (req.body !== undefined) {
    headers["content-type"] = "application/json; charset=utf-8";
    body = JSON.stringify(req.body);
  }
  if (req.method === "GET" && body !== undefined) return refuse("request_invalid");
  return { url, method: req.method, headers, body };
}

/** The credential for one request, in the place the app's catalog entry says. */
export function applyCredential(app: ApiApp, token: string, target: { url: URL; headers: Record<string, string> }): void {
  const a = app.auth;
  if (a.type === "oauth2") target.headers.authorization = `Bearer ${token}`;
  else if (a.header) target.headers[a.header.toLowerCase()] = a.scheme ? `${a.scheme} ${token}` : token;
  else if (a.query) target.url.searchParams.set(a.query, token);
}

export type Answer = { readonly status: number; readonly contentType: string; readonly body: unknown; readonly retryAfterSeconds?: number };

/** Reads a response: JSON is parsed, text is decoded and cut, anything else is reported as binary without being returned. Headers are never returned. */
export async function readAnswer(res: Response): Promise<Answer> {
  const contentType = (res.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
  const retry = Number(res.headers.get("retry-after"));
  const retryAfterSeconds = Number.isFinite(retry) && retry >= 0 ? Math.min(Math.floor(retry), 3600) : undefined;
  const base = { status: res.status, contentType, ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}) };
  const bytes = new Uint8Array(await res.arrayBuffer());
  if (bytes.length === 0) return { ...base, body: undefined };
  const text = () => new TextDecoder("utf-8", { fatal: false }).decode(bytes);
  if (contentType.includes("json")) {
    try {
      return { ...base, body: JSON.parse(text()) };
    } catch {
      return { ...base, body: clip(text(), MAX_TEXT_CHARS) };
    }
  }
  if (contentType.startsWith("text/") || contentType.endsWith("+xml") || contentType === "application/xml") return { ...base, body: clip(text(), MAX_TEXT_CHARS) };
  return { ...base, body: { binary: true, bytes: bytes.length, content_type: contentType || "unknown" } };
}

/** A machine-readable error code from the provider's answer, only if it looks like one. Free text is never passed on. */
export function providerCode(body: unknown): string | undefined {
  const o = rec(body);
  const candidates = [o?.error, rec(o?.error)?.status, rec(o?.error)?.code, rec(rec(o?.error)?.errors?.[0])?.reason, o?.code];
  for (const c of candidates) {
    const s = str(c);
    if (s && /^[A-Za-z0-9_.:-]{1,64}$/.test(s)) return s;
  }
  return undefined;
}

/** Cuts a result that is too large, and takes out the token if the provider echoed it back. */
export function finalize(result: unknown, token: string): { result: unknown; truncated: boolean } {
  let text: string;
  try {
    text = JSON.stringify(result) ?? "null";
  } catch {
    return { result: { error: "unserializable" }, truncated: false };
  }
  if (token.length >= 8 && text.includes(token)) text = text.split(token).join("[redacted]");
  if (text.length > MAX_RESULT_CHARS) return { result: { truncated: true, preview: clip(text, MAX_RESULT_CHARS) }, truncated: true };
  return { result: JSON.parse(text), truncated: false };
}

export const toolOf = (app: ApiApp, name: string): ApiTool | undefined => app.tools.find((t) => t.name === name);
