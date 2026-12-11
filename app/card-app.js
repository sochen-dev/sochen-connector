/**
 * The card app: what an MCP Apps host shows in its sandboxed iframe for a tool of the connector's gateway.
 * scripts/build-card-app.ts bundles it, with the three source files it imports and nothing else, into one
 * script that is inlined into the ui:// resource.
 *
 * It does four things and nothing else:
 *   1. the ui/initialize handshake with the host (JSON-RPC over postMessage, to window.parent only);
 *   2. draws the card the gateway put in the tool result's _meta, after cleaning it with the same gate the
 *      server uses, as DOM elements whose text is only ever set as text;
 *   3. tells the host its size;
 *   4. asks the host to open a link when the person clicks one.
 * It never calls a tool, never sends a chat message, never updates the model's context, never loads
 * anything from the network, stores nothing, and has no way to approve anything.
 */
import { cleanCard, httpsUrl } from "../src/cards/spec.ts";
import { viewOf } from "../src/cards/view.ts";

const PROTOCOL = "2026-01-26";
/** Where the gateway puts the card in a tool result: `_meta`, which hosts do not show the model. */
const CARD_KEY = "sochen-connector/card";
const host = window.parent;
const hasHost = host !== window;

// ---- JSON-RPC over postMessage, with the host only ----
let nextId = 0;
const waiting = new Map();
const post = (message) => {
  if (hasHost) host.postMessage({ jsonrpc: "2.0", ...message }, "*");
};
const request = (method, params) =>
  new Promise((resolve, reject) => {
    if (!hasHost) return reject(new Error("no host"));
    nextId += 1;
    waiting.set(nextId, { resolve, reject });
    post({ id: nextId, method, params });
  });
const notify = (method, params) => post({ method, params });

/** Whether the host said it opens links. Without that, a link is shown as its address. */
let canOpenLinks = false;
let lastResult = null;
let cancelled = false;

/** Opens a link through the host, which decides whether to. Resolves false when it could not. */
const openLink = (url) => {
  const href = httpsUrl(url);
  if (!href) return Promise.resolve(false);
  return request("ui/open-link", { url: href }).then(
    () => true,
    () => false,
  );
};

// ---- theme: the host's variables, checked, set through the style object ----
function applyContext(context) {
  if (!context || typeof context !== "object") return;
  const root = document.documentElement;
  if (context.theme === "light" || context.theme === "dark") {
    root.style.colorScheme = context.theme;
    document.body.dataset.theme = context.theme;
  }
  const variables = context.styles && typeof context.styles === "object" ? context.styles.variables : undefined;
  if (variables && typeof variables === "object") {
    for (const [name, value] of Object.entries(variables)) {
      // A custom property name, and a value that cannot load anything.
      if (!/^--[a-z0-9-]{1,64}$/.test(name) || typeof value !== "string" || value.length > 300 || /url\s*\(|@import|expression\s*\(|[;{}<>\\]/i.test(value)) continue;
      root.style.setProperty(name, value);
    }
  }
}

// ---- drawing: the layout the server uses for its HTML, built as elements with text set as text ----
const ELEMENTS = new Set(["article", "header", "section", "div", "h2", "h3", "p", "span", "dl", "dt", "dd", "ul", "li", "table", "thead", "tbody", "tr", "th", "td"]);

function el(tag, className, text) {
  const node = document.createElement(ELEMENTS.has(tag) ? tag : "div");
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function linkNode(className, label, href) {
  if (!canOpenLinks) {
    // The host cannot open it: show where it goes, as text the person can copy.
    const box = el("span", className);
    box.append(document.createTextNode(label === href ? href : `${label}: `));
    if (label !== href) box.append(el("span", "sc-url", href));
    return box;
  }
  // No href: the only way out of the frame is the host's open-link request.
  const a = document.createElement("a");
  a.className = className;
  a.textContent = label;
  a.title = href;
  a.setAttribute("role", "link");
  a.tabIndex = 0;
  const go = (event) => {
    event.preventDefault();
    openLink(href).then((ok) => {
      if (!ok && !a.nextSibling) a.after(el("div", "sc-note", href));
    });
  };
  a.addEventListener("click", go);
  a.addEventListener("keydown", (event) => (event.key === "Enter" ? go(event) : undefined));
  return a;
}

function build(view) {
  if (view.t === "a") return view.href ? linkNode(view.c, view.x ?? view.href, view.href) : el("span");
  const node = el(view.t, view.c, view.x);
  for (const child of view.k ?? []) node.append(build(child));
  for (const child of view.slot ?? []) {
    const drawn = drawNode(child);
    if (!drawn) continue;
    if (view.each) {
      const wrap = el(view.each);
      wrap.append(drawn);
      node.append(wrap);
    } else node.append(drawn);
  }
  return node;
}

function drawNode(node) {
  const view = node && typeof node === "object" && typeof node.type === "string" ? viewOf(node.type, node) : undefined;
  return view ? build(view) : null;
}

const textOf = (result) => {
  const first = Array.isArray(result?.content) ? result.content.find((c) => c && c.type === "text" && typeof c.text === "string") : undefined;
  return first ? first.text : "";
};

function render() {
  const root = document.getElementById("card");
  let drawn;
  if (cancelled) drawn = el("div", "sc-quiet", "Cancelled.");
  else if (!lastResult) drawn = el("div", "sc-quiet", "Working…");
  else {
    const meta = lastResult._meta && typeof lastResult._meta === "object" ? lastResult._meta : {};
    // The same gate as on the server: only the eleven components, plain text, https links.
    const card = cleanCard(meta[CARD_KEY]);
    drawn = card ? drawNode(card) : null;
    if (!drawn) {
      const text = textOf(lastResult) || "Done.";
      drawn = el("div", "sc-card");
      drawn.append(el("div", "sc-fallback", text.length > 4000 ? `${text.slice(0, 4000)}…` : text));
    }
  }
  root.replaceChildren(drawn);
}

window.addEventListener("message", (event) => {
  if (event.source !== host) return;
  const m = event.data;
  if (!m || typeof m !== "object" || m.jsonrpc !== "2.0") return;
  if (typeof m.method !== "string") {
    const entry = waiting.get(m.id);
    if (!entry) return;
    waiting.delete(m.id);
    if (m.error) entry.reject(new Error("refused"));
    else entry.resolve(m.result);
    return;
  }
  switch (m.method) {
    case "ui/notifications/tool-result":
      lastResult = m.params && typeof m.params === "object" ? m.params : {};
      cancelled = false;
      render();
      return;
    case "ui/notifications/tool-cancelled":
      cancelled = true;
      render();
      return;
    case "ui/notifications/host-context-changed":
      applyContext(m.params);
      return;
    case "ui/resource-teardown":
    case "ping":
      if (m.id !== undefined) post({ id: m.id, result: {} });
      return;
    default:
      // Anything else the host asks of this app, it does not do.
      if (m.id !== undefined) post({ id: m.id, error: { code: -32601, message: "Method not found" } });
  }
});

// ---- size: the host is told the content's height whenever it changes ----
function watchSize() {
  let scheduled = false;
  let lastWidth = 0;
  let lastHeight = 0;
  const measure = () => {
    if (scheduled) return;
    scheduled = true;
    requestAnimationFrame(() => {
      scheduled = false;
      const width = Math.ceil(window.innerWidth);
      // A frame that has not been given its width yet would measure every word on its own line.
      if (width === 0) return;
      const root = document.documentElement;
      const before = root.style.height;
      root.style.height = "max-content";
      const height = Math.ceil(root.getBoundingClientRect().height);
      root.style.height = before;
      if (width === lastWidth && height === lastHeight) return;
      lastWidth = width;
      lastHeight = height;
      notify("ui/notifications/size-changed", { width, height });
    });
  };
  measure();
  const observer = new ResizeObserver(measure);
  observer.observe(document.documentElement);
  observer.observe(document.body);
  window.addEventListener("resize", measure);
}

render();

request("ui/initialize", { appInfo: { name: "sochen-connector-card", version: "1" }, appCapabilities: {}, protocolVersion: PROTOCOL }).then(
  (result) => {
    const context = result && typeof result === "object" ? result.hostContext : undefined;
    applyContext(context);
    canOpenLinks = Boolean(result && result.hostCapabilities && result.hostCapabilities.openLinks);
    render();
    notify("ui/notifications/initialized", {});
    watchSize();
  },
  () => undefined,
);
