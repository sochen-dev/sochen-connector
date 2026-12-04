import { randomBytes } from "node:crypto";
import type { Connector } from "../connector.js";
import { type Principal, samePrincipal } from "../types.js";

export interface HttpOptions {
  /**
   * Who is in the browser making this request, from the host's own session. Mandatory: it is
   * what stops someone from signing another person's account into their own agent. Return null
   * when the request carries no session (the start page then asks the person to confirm).
   */
  readonly resolvePrincipal: (request: Request) => Principal | null | Promise<Principal | null>;
  /** A human-readable name for an account, shown on the confirmation page ("jo@example.com"). */
  readonly describePrincipal: (principal: Principal) => string | Promise<string>;
}

export interface Handlers {
  /** GET and POST at the start path. */
  readonly start: (request: Request) => Promise<Response>;
  /** GET at the callback path. */
  readonly callback: (request: Request) => Promise<Response>;
  /** Routes by path: start, callback, else 404. */
  readonly handle: (request: Request) => Promise<Response>;
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

const SECURITY = {
  "cache-control": "no-store",
  "referrer-policy": "no-referrer",
  "x-frame-options": "DENY",
  "x-content-type-options": "nosniff",
  "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
} as const;

const PAGE_CSS = "body{font:16px system-ui,sans-serif;max-width:32rem;margin:15vh auto;padding:0 1rem;color:#111}button{font:inherit;padding:.6rem 1.2rem;border-radius:.5rem;border:1px solid #111;background:#111;color:#fff;cursor:pointer}@media(prefers-color-scheme:dark){body{background:#111;color:#eee}button{background:#eee;color:#111;border-color:#eee}}";

function page(title: string, body: string, status: number, extra: Record<string, string | string[]> = {}): Response {
  const headers = new Headers({ ...SECURITY, "content-type": "text/html; charset=utf-8" });
  for (const [k, v] of Object.entries(extra)) for (const one of Array.isArray(v) ? v : [v]) headers.append(k, one);
  return new Response(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title><style>${PAGE_CSS}</style><body>${body}</body></html>`, { status, headers });
}

/** Fixed text: it never reflects anything from the request or the server. */
const errorPage = (status = 400) => page("Sign-in link", "<h1>This sign-in link can't be used</h1><p>It may have expired or already been used. Go back to the app and start again.</p>", status);

function redirect(location: string, extra: Record<string, string> = {}): Response {
  return new Response(null, { status: 303, headers: { ...SECURITY, location, ...extra } });
}

function cookieValue(request: Request, name: string): string | undefined {
  for (const part of (request.headers.get("cookie") ?? "").split(";")) {
    const at = part.indexOf("=");
    if (at > 0 && part.slice(0, at).trim() === name) return part.slice(at + 1).trim();
  }
  return undefined;
}

export function createHandlers(connector: Connector, options: HttpOptions): Handlers {
  const secure = connector.baseOrigin.startsWith("https:");
  const cookieName = secure ? "__Host-sochen_connector" : "sochen_connector";
  const setCookie = (nonce: string) => `${cookieName}=${nonce}; Path=/; HttpOnly; SameSite=Lax; Max-Age=900${secure ? "; Secure" : ""}`;
  const who = async (request: Request): Promise<{ ok: true; principal: Principal | null } | { ok: false }> => {
    try {
      return { ok: true, principal: (await options.resolvePrincipal(request)) ?? null };
    } catch {
      return { ok: false };
    }
  };

  const start = async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    const pendingId = url.searchParams.get("p");
    if (!pendingId || pendingId.length > 64 || (request.method !== "GET" && request.method !== "POST")) return errorPage();
    const pending = await connector.inspectPending(pendingId);
    if (!pending || pending.status !== "created") return errorPage();
    const me = await who(request);
    if (!me.ok) return errorPage(500);
    if (me.principal && !samePrincipal(me.principal, pending.principal)) return errorPage(403);

    if (request.method === "GET") {
      const nonce = randomBytes(32).toString("base64url");
      try {
        if (me.principal) return redirect(await connector.startInBrowser(pendingId, nonce), { "set-cookie": setCookie(nonce) });
        if (!(await connector.rememberBrowser(pendingId, nonce))) return errorPage();
        let account: string;
        try {
          account = await options.describePrincipal(pending.principal);
        } catch {
          return errorPage(500);
        }
        return page(
          `Connect ${pending.app.name}`,
          `<h1>Connect ${esc(pending.app.name)}?</h1><p>You're connecting <strong>${esc(pending.app.name)}</strong> to <strong>${esc(account)}</strong>.</p><p>If that isn't your account, close this page.</p><form method="post" action="${esc(`${connector.startPath}?p=${encodeURIComponent(pendingId)}`)}"><input type="hidden" name="n" value="${esc(nonce)}"><button type="submit">Continue</button></form>`,
          200,
          { "set-cookie": setCookie(nonce) },
        );
      } catch {
        return errorPage();
      }
    }

    // POST: the Continue button. The form's nonce must equal this browser's cookie (a cross-site form can't send the cookie).
    const origin = request.headers.get("origin");
    if (origin !== null && origin !== connector.baseOrigin) return errorPage(403);
    const cookie = cookieValue(request, cookieName);
    let formNonce: string | null = null;
    try {
      const text = await request.text();
      if (text.length <= 2048) formNonce = new URLSearchParams(text).get("n");
    } catch {
      /* fall through */
    }
    if (!cookie || !formNonce || cookie !== formNonce) return errorPage(403);
    try {
      return redirect(await connector.startInBrowser(pendingId, cookie, { mustMatchRemembered: true }), { "set-cookie": setCookie(cookie) });
    } catch {
      return errorPage();
    }
  };

  const callback = async (request: Request): Promise<Response> => {
    if (request.method !== "GET") return errorPage(405);
    const me = await who(request);
    try {
      const outcome = await connector.handleCallback(new URL(request.url).searchParams, { cookieNonce: cookieValue(request, cookieName), principal: me.ok ? me.principal : null });
      return outcome.kind === "redirect" ? redirect(outcome.location) : errorPage();
    } catch {
      return errorPage(500);
    }
  };

  return {
    start,
    callback,
    handle: async (request) => {
      const path = new URL(request.url).pathname;
      if (path === connector.startPath) return start(request);
      if (path === connector.callbackPath) return callback(request);
      return new Response("Not found", { status: 404, headers: SECURITY });
    },
  };
}
