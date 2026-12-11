import { randomBytes } from "node:crypto";
import type { Connector } from "../connector.js";
import { PROVIDER_HELP } from "../catalog/providers.js";
import { CARD_CSS, toCardHtml } from "../cards/html.js";
import { ConnectorError, type Principal, samePrincipal } from "../types.js";
import { withTimeout } from "../util.js";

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
  /** GET at the connect path: signs the signed-in person in to an app (`?app=<id>`). */
  readonly connect: (request: Request) => Promise<Response>;
  /** GET and POST at the client path: where a person saves their own OAuth client for a provider (`?provider=<name>`). */
  readonly client: (request: Request) => Promise<Response>;
  /** GET and POST at `<approvePath>/<id>`: where the person approves or declines one request. */
  readonly approve: (request: Request) => Promise<Response>;
  /** Routes by path: start, callback, connect, client, approve, else 404. */
  readonly handle: (request: Request) => Promise<Response>;
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

const SECURITY = {
  "cache-control": "no-store",
  "referrer-policy": "no-referrer",
  "x-frame-options": "DENY",
  "x-content-type-options": "nosniff",
  "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
} as const;

const PAGE_CSS = "body{font:16px system-ui,sans-serif;max-width:32rem;margin:15vh auto;padding:0 1rem;color:#111}button{font:inherit;padding:.6rem 1.2rem;border-radius:.5rem;border:1px solid #111;background:#111;color:#fff;cursor:pointer}@media(prefers-color-scheme:dark){body{background:#111;color:#eee}button{background:#eee;color:#111;border-color:#eee}}";

/** What the approval page adds: the preview card's styles, and the exact request folded away under it. */
const APPROVAL_CSS = `${CARD_CSS}.sc-root{margin:1rem 0}.sc-link{display:inline;border:0;padding:0;font-weight:400;text-decoration:underline}details{margin:1rem 0;font-size:14px}summary{cursor:pointer}pre{white-space:pre-wrap;overflow-wrap:anywhere;font-size:13px;max-height:24rem;overflow:auto;padding:.75rem;border:1px solid #8884;border-radius:.5rem}`;

function page(title: string, body: string, status: number, extra: Record<string, string | string[]> = {}, css = ""): Response {
  const headers = new Headers({ ...SECURITY, "content-type": "text/html; charset=utf-8" });
  for (const [k, v] of Object.entries(extra)) for (const one of Array.isArray(v) ? v : [v]) headers.append(k, one);
  return new Response(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title><style>${PAGE_CSS}${css}</style><body>${body}</body></html>`, { status, headers });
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

const MAX_FORM_BYTES = 2048;
/** A host hook that doesn't answer in this long counts as failed. */
const HOST_TIMEOUT_MS = 5_000;

/** Reads a small form body, giving up as soon as it passes the cap instead of reading it all first. Null when too large or unreadable. */
async function readSmallBody(request: Request, max: number): Promise<string | null> {
  const declared = request.headers.get("content-length");
  if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > max)) return null;
  if (!request.body) return "";
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > max) {
        await reader.cancel().catch(() => undefined);
        return null;
      }
      chunks.push(value);
    }
  } catch {
    return null;
  }
  return Buffer.concat(chunks).toString("utf8");
}

export function createHandlers(connector: Connector, options: HttpOptions): Handlers {
  const secure = connector.baseOrigin.startsWith("https:");
  const cookieName = secure ? "__Host-sochen_connector" : "sochen_connector";
  const setCookie = (nonce: string) => `${cookieName}=${nonce}; Path=/; HttpOnly; SameSite=Lax; Max-Age=900${secure ? "; Secure" : ""}`;
  const clearCookie = `${cookieName}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure ? "; Secure" : ""}`;
  const who = async (request: Request): Promise<{ ok: true; principal: Principal | null } | { ok: false }> => {
    try {
      return { ok: true, principal: (await withTimeout(Promise.resolve(options.resolvePrincipal(request)), HOST_TIMEOUT_MS)) ?? null };
    } catch {
      return { ok: false };
    }
  };

  /** A store error is the server's trouble, not a bad link: it gets a 503 (with the page's headers) and never escapes the handler. */
  const start = async (request: Request): Promise<Response> => {
    try {
      return await startPage(request);
    } catch (e) {
      connector.reportStoreError("start", e);
      return errorPage(503);
    }
  };

  const startPage = async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    const pendingId = url.searchParams.get("p");
    if (!pendingId || pendingId.length > 64 || (request.method !== "GET" && request.method !== "POST")) return errorPage();
    const pending = await connector.inspectPending(pendingId);
    if (!pending || pending.status !== "created") return errorPage();
    const me = await who(request);
    if (!me.ok) return errorPage(500);
    if (me.principal && !samePrincipal(me.principal, pending.principal)) return errorPage(403);
    if (pending.app.kind === "api" && pending.app.auth.type === "apiKey") return keyPage(request, pendingId, pending.app, me.principal);

    if (request.method === "GET") {
      const fresh = randomBytes(32).toString("base64url");
      try {
        if (me.principal) return redirect(await connector.startInBrowser(pendingId, fresh), { "set-cookie": setCookie(fresh) });
        // No session: nothing is stored. Every visit gets its own nonce; the one whose Continue arrives first binds the sign-in.
        const nonce = fresh;
        let account: string;
        try {
          account = await withTimeout(Promise.resolve(options.describePrincipal(pending.principal)), HOST_TIMEOUT_MS);
        } catch {
          return errorPage(500);
        }
        return page(
          `Connect ${pending.app.name}`,
          `<h1>Connect ${esc(pending.app.name)}?</h1><p>You're connecting <strong>${esc(pending.app.name)}</strong> to <strong>${esc(account)}</strong>.</p><p>If that isn't your account, close this page.</p><form method="post" action="${esc(`${connector.startPath}?p=${encodeURIComponent(pendingId)}`)}"><input type="hidden" name="n" value="${esc(nonce)}"><button type="submit">Continue</button></form>`,
          200,
          { "set-cookie": setCookie(nonce) },
        );
      } catch (e) {
        if (e instanceof ConnectorError) return errorPage();
        throw e;
      }
    }

    // POST: the Continue button. The form's nonce must equal this browser's cookie (a cross-site form can't send the cookie).
    const origin = request.headers.get("origin");
    if (origin !== null && origin !== connector.baseOrigin) return errorPage(403);
    const cookie = cookieValue(request, cookieName);
    const text = await readSmallBody(request, MAX_FORM_BYTES);
    const formNonce = text === null ? null : new URLSearchParams(text).get("n");
    if (!cookie || !formNonce || cookie !== formNonce) return errorPage(403);
    try {
      return redirect(await connector.startInBrowser(pendingId, cookie, { confirmedWithoutSession: true }), { "set-cookie": setCookie(cookie) });
    } catch (e) {
      if (e instanceof ConnectorError) return errorPage();
      throw e;
    }
  };

  // ---- pages that need the host's own session: the key page, the client page, the connect link and approvals ----
  const formCookie = secure ? "__Host-sochen_form" : "sochen_form";
  const setForm = (nonce: string) => `${formCookie}=${nonce}; Path=/; HttpOnly; SameSite=Lax; Max-Age=900${secure ? "; Secure" : ""}`;
  const MAX_PAGE_FORM = 4096;
  const needSession = () => page("Sign in", "<h1>Sign in first</h1><p>Open this page from the app, signed in to your account.</p>", 401);
  const bad = (status = 400) => page("Not available", "<h1>This page can't be used</h1><p>The link may have expired, or it belongs to someone else.</p>", status);

  /** Reads a form post: same origin, the form's nonce equal to this browser's cookie, a small body. Null when any check fails. */
  const readForm = async (request: Request): Promise<URLSearchParams | null> => {
    const origin = request.headers.get("origin");
    if (origin !== null && origin !== connector.baseOrigin) return null;
    const cookie = cookieValue(request, formCookie);
    const text = await readSmallBody(request, MAX_PAGE_FORM);
    if (text === null) return null;
    const form = new URLSearchParams(text);
    const n = form.get("n");
    return cookie && n && cookie === n ? form : null;
  };
  const withNonce = (html: (nonce: string) => string, status = 200, css = "", headers: Record<string, string> = {}): Response => {
    const nonce = randomBytes(32).toString("base64url");
    return page("Connector", html(nonce), status, { "set-cookie": setForm(nonce), ...headers }, css);
  };

  const keyPage = async (request: Request, pendingId: string, app: NonNullable<Awaited<ReturnType<Connector["inspectPending"]>>>["app"], me: Principal | null): Promise<Response> => {
    if (!me) return needSession();
    if (app.kind !== "api" || app.auth.type !== "apiKey") return errorPage();
    const action = `${connector.startPath}?p=${encodeURIComponent(pendingId)}`;
    const form = (nonce: string, message = "") => `<h1>Connect ${esc(app.name)}</h1><p>${esc(app.auth.type === "apiKey" ? app.auth.help : "")}</p>${message ? `<p><strong>${esc(message)}</strong></p>` : ""}<p>Paste the key here. It is stored encrypted and is never shown to the assistant.</p><form method="post" action="${esc(action)}"><input type="hidden" name="n" value="${esc(nonce)}"><p><input name="key" type="password" autocomplete="off" required style="width:100%;font:inherit;padding:.5rem"></p><button type="submit">Save key</button></form>`;
    const show = (message?: string, status = 200) => withNonce((nonce) => form(nonce, message), status);
    if (request.method === "GET") return show();
    const body = await readForm(request);
    if (!body) return bad(403);
    try {
      const done = await connector.submitApiKey(me, pendingId, body.get("key") ?? "");
      return done.callbackUrl ? redirect(done.callbackUrl, { "set-cookie": `${formCookie}=; Path=/; Max-Age=0` }) : page("Connected", `<h1>${esc(done.appName)} is connected</h1><p>You can close this page and go back to the app.</p>`, 200);
    } catch (e) {
      if (e instanceof ConnectorError && e.code === "key_invalid") return show("That doesn't look like an API key. Check it and try again.", 400);
      if (e instanceof ConnectorError) return errorPage();
      throw e;
    }
  };

  const guarded = (fn: (request: Request, me: Principal) => Promise<Response>) => async (request: Request): Promise<Response> => {
    try {
      const me = await who(request);
      if (!me.ok) return errorPage(500);
      if (!me.principal) return needSession();
      return await fn(request, me.principal);
    } catch (e) {
      connector.reportStoreError("page", e);
      return errorPage(503);
    }
  };

  const connect = guarded(async (request, me) => {
    if (request.method !== "GET") return errorPage(405);
    const url = new URL(request.url);
    const appId = url.searchParams.get("app") ?? "";
    const app = connector.catalog.find((a) => a.id === appId);
    if (!app) return bad(404);
    if ((await connector.listConnected(me)).some((g) => g.appId === app.id)) return page("Connected", `<h1>${esc(app.name)} is already connected</h1><p>You can close this page.</p>`, 200);
    try {
      const result = await connector.call(me, { app: app.id, tool: "connect" });
      if (result.status === "needs_sign_in") return redirect(result.url);
      if (result.status === "needs_setup") return redirect(result.url);
      return bad(404);
    } catch {
      return bad(500);
    }
  });

  const client = guarded(async (request, me) => {
    const url = new URL(request.url);
    const provider = url.searchParams.get("provider") ?? "";
    const help = PROVIDER_HELP[provider];
    if (!connector.providers().includes(provider) || !connector.canBringOwnClient(provider)) return bad(404);
    const name = help?.name ?? provider;
    const here = `${connector.clientPath}?provider=${encodeURIComponent(provider)}`;
    const render = async (message = "", status = 200) => {
      const saved = await connector.personalClientInfo(me, provider);
      const apps = connector.providerApps(provider);
      const scopes = [...new Set(apps.flatMap((a) => (a.auth.type === "oauth2" ? a.auth.scopes : [])))];
      const steps = (help?.steps ?? []).map((s) => `<li>${esc(s)}</li>`).join("");
      return withNonce(
        (nonce) =>
          `<h1>Use your own ${esc(name)} client</h1>${message ? `<p><strong>${esc(message)}</strong></p>` : ""}<p>This lets you connect ${esc(apps.map((a) => a.name).join(", "))} with an app you own, so nobody has to review it for you.</p><p>Redirect address (paste it exactly):</p><pre>${esc(connector.redirectUri)}</pre>${help ? `<p><a href="${esc(help.consoleUrl)}" rel="noreferrer noopener">Open the ${esc(name)} console</a></p>` : ""}<ol>${steps}</ol><p>Permissions the apps ask for:</p><pre>${esc(scopes.join("\n"))}</pre>${help?.note ? `<p>${esc(help.note)}</p>` : ""}${saved ? `<p>A client is saved: <code>${esc(saved.id)}</code>. Its secret is stored encrypted and is not shown.</p><form method="post" action="${esc(here)}"><input type="hidden" name="n" value="${esc(nonce)}"><input type="hidden" name="action" value="delete"><button type="submit">Remove it and disconnect the apps that used it</button></form><p>To replace it, save a new one below (apps connected with the old one are disconnected).</p>` : ""}<form method="post" action="${esc(here)}"><input type="hidden" name="n" value="${esc(nonce)}"><input type="hidden" name="action" value="save"><p><label>Client ID<br><input name="id" autocomplete="off" required style="width:100%;font:inherit;padding:.5rem"></label></p><p><label>Client secret<br><input name="secret" type="password" autocomplete="off" required style="width:100%;font:inherit;padding:.5rem"></label></p><button type="submit">Save</button></form>`,
        status,
      );
    };
    if (request.method === "GET") return render(url.searchParams.has("saved") ? "Saved. You can connect the apps now." : url.searchParams.has("deleted") ? "Removed." : "");
    if (request.method !== "POST") return errorPage(405);
    const form = await readForm(request);
    if (!form) return bad(403);
    try {
      if (form.get("action") === "delete") {
        await connector.deletePersonalClient(me, provider);
        return redirect(`${here}&deleted=1`);
      }
      await connector.savePersonalClient(me, provider, { id: form.get("id") ?? "", secret: form.get("secret") ?? "" });
      return redirect(`${here}&saved=1`);
    } catch (e) {
      // Fixed text only: nothing the person typed is echoed back.
      if (e instanceof ConnectorError && (e.code === "client_invalid" || e.code === "rate_limited" || e.code === "personal_clients_off" || e.code === "disconnect_incomplete")) {
        return render(e.code === "client_invalid" ? "That client ID or secret doesn't look right. Check them and try again." : "That didn't work right now. Try again later.", 400);
      }
      throw e;
    }
  });

  const approve = guarded(async (request, me) => {
    const path = new URL(request.url).pathname;
    let id = "";
    try {
      id = decodeURIComponent(path.slice(connector.approvePath.length + 1));
    } catch {
      return bad(404);
    }
    const a = id.length > 0 && id.length <= 64 ? await connector.getApproval(me, id) : undefined;
    if (!a) return bad(404);
    const here = `${connector.approvePath}/${encodeURIComponent(id)}`;
    // The preview is drawn from the sealed input of this approval and written as escaped, script-free HTML.
    let preview = "";
    try {
      preview = toCardHtml(a.preview);
    } catch {
      preview = "";
    }
    const show = (message = "") =>
      withNonce(
        (nonce) => {
          const open = a.status === "pending";
          const verdict = open ? "" : `<p><strong>${a.status === "approved" ? "Approved. The assistant can go ahead." : a.status === "denied" ? "Declined." : a.status === "used" ? "Already done." : "This request has expired."}</strong></p>`;
          const exact = `<pre>${esc(a.details)}</pre>`;
          // When the card had to cut something, the exact request is shown open, not folded away.
          const details = preview ? `${preview}<details${a.complete ? "" : " open"}><summary>The exact request</summary>${exact}</details>` : exact;
          const tooLong = a.reviewable ? "" : "<p><strong>This request is too long to show in full here, so it cannot be approved on this page.</strong></p>";
          return `<h1>Approve this?</h1>${message ? `<p><strong>${esc(message)}</strong></p>` : ""}<p>The assistant wants to do this in <strong>${esc(a.appName)}</strong> (${esc(a.risk)}):</p><p><strong>${esc(a.summary)}</strong></p>${details}${tooLong}${verdict}${open ? `<form method="post" action="${esc(here)}"><input type="hidden" name="n" value="${esc(nonce)}">${a.reviewable ? '<button type="submit" name="decision" value="approve">Approve</button> ' : ""}<button type="submit" name="decision" value="decline" style="background:transparent;color:inherit">Decline</button></form>` : ""}`;
        },
        200,
        APPROVAL_CSS,
        // A second policy, enforced with the first: the approval form posts only to this page's own origin.
        { "content-security-policy": "form-action 'self'" },
      );
    if (request.method === "GET") return show();
    if (request.method !== "POST") return errorPage(405);
    const form = await readForm(request);
    if (!form) return bad(403);
    const decision = form.get("decision");
    if (decision !== "approve" && decision !== "decline") return bad(400);
    // Nobody approves what the page could not show them in full.
    if (decision === "approve" && !a.reviewable) return show("This request is too long to approve here.");
    await (decision === "approve" ? connector.approve(me, id) : connector.declineApproval(me, id));
    return redirect(here);
  });

  const callback = async (request: Request): Promise<Response> => {
    if (request.method !== "GET") return errorPage(405);
    const me = await who(request);
    try {
      const outcome = await connector.handleCallback(new URL(request.url).searchParams, { cookieNonce: cookieValue(request, cookieName), principal: me.ok ? me.principal : null });
      // The nonce has done its job once the callback has been handled.
      if (outcome.kind === "redirect") return redirect(outcome.location, { "set-cookie": clearCookie });
      if (outcome.kind === "connected") return page("Connected", `<h1>${esc(outcome.appName)} is connected</h1><p>You can close this page and go back to the app.</p>`, 200, { "set-cookie": clearCookie });
      if (outcome.kind === "failed") return page("Not connected", "<h1>That didn't work</h1><p>The app wasn't connected. Go back and try again.</p>", 400, { "set-cookie": clearCookie });
      return errorPage(400);
    } catch {
      return errorPage(500);
    }
  };

  return {
    start,
    callback,
    connect,
    client,
    approve,
    handle: async (request) => {
      const path = new URL(request.url).pathname;
      if (path === connector.startPath) return start(request);
      if (path === connector.callbackPath) return callback(request);
      if (path === connector.connectPath) return connect(request);
      if (path === connector.clientPath) return client(request);
      if (path.startsWith(`${connector.approvePath}/`)) return approve(request);
      return new Response("Not found", { status: 404, headers: SECURITY });
    },
  };
}
