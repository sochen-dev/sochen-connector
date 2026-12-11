/**
 * The card app: what an MCP Apps host shows in its sandboxed iframe for a tool of the connector's gateway.
 * It is bundled into one script by scripts/build-card-app.mjs and inlined into the ui:// resource.
 *
 * It does four things and nothing else:
 *   1. the ui/initialize handshake with the host (JSON-RPC over postMessage, to window.parent only);
 *   2. draws the card the gateway put in the tool result (OpenUI Lang, rendered with the registered components);
 *   3. tells the host its size;
 *   4. asks the host to open a link when the person clicks one.
 * It never calls a tool, never sends a chat message, never updates the model's context, never loads
 * anything from the network, and has no way to approve anything.
 */
import { Component, Fragment, createElement as h, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { Renderer, createLibrary, defineComponent } from "@openuidev/react-lang";
import { cardLibrarySpec } from "../src/cards/library.ts";
import { httpsUrl } from "../src/cards/spec.ts";
import { viewOf } from "../src/cards/view.ts";

const PROTOCOL = "2026-01-26";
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
    const id = (nextId += 1);
    waiting.set(id, { resolve, reject });
    post({ id, method, params });
  });
const notify = (method, params) => post({ method, params });

const listeners = new Set();
const state = { result: null, cancelled: false, canOpenLinks: false };
const update = (patch) => {
  Object.assign(state, patch);
  for (const fn of listeners) fn({ ...state });
};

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
      update({ result: m.params && typeof m.params === "object" ? m.params : {}, cancelled: false });
      return;
    case "ui/notifications/tool-cancelled":
      update({ cancelled: true });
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

// ---- components: the registered set, laid out by the same function the server uses ----
function HostLink({ className, label, href }) {
  const [shown, setShown] = useState(false);
  const go = (e) => {
    e.preventDefault();
    openLink(href).then((ok) => {
      if (!ok) setShown(true);
    });
  };
  // No href attribute: the only way out is the host's open-link request.
  return h(
    Fragment,
    null,
    h("a", { className, role: "link", tabIndex: 0, title: href, onClick: go, onKeyDown: (e) => (e.key === "Enter" ? go(e) : undefined) }, label),
    shown ? h("div", { className: "sc-note" }, href) : null,
  );
}

function draw(view, renderNode, key) {
  if (view.t === "a") return view.href ? h(HostLink, { key, className: view.c, label: view.x ?? view.href, href: view.href }) : null;
  const children = [];
  if (view.x !== undefined) children.push(view.x);
  (view.k ?? []).forEach((child, i) => children.push(draw(child, renderNode, `k${i}`)));
  (view.slot ?? []).forEach((child, i) => children.push(h(view.each ?? Fragment, { key: `s${i}` }, renderNode(child))));
  return h(view.t, { key, className: view.c || undefined }, ...children);
}

const library = createLibrary({
  root: cardLibrarySpec.root,
  components: cardLibrarySpec.components.map((spec) =>
    defineComponent({
      name: spec.name,
      description: spec.description,
      props: spec.props,
      component: ({ props, renderNode }) => {
        const view = viewOf(spec.name, props ?? {});
        return view ? draw(view, renderNode, undefined) : null;
      },
    }),
  ),
});

class Guard extends Component {
  constructor(props) {
    super(props);
    this.state = { failed: false };
  }
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    return this.state.failed ? this.props.fallback : this.props.children;
  }
}

const textOf = (result) => {
  const structured = result && typeof result.structuredContent === "object" && result.structuredContent ? result.structuredContent : {};
  if (typeof structured.text === "string" && structured.text) return structured.text;
  const first = Array.isArray(result?.content) ? result.content.find((c) => c && c.type === "text" && typeof c.text === "string") : undefined;
  return first ? first.text : "";
};
const Plain = ({ text }) => h("div", { className: "sc-card" }, h("div", { className: "sc-fallback" }, text.length > 4000 ? `${text.slice(0, 4000)}…` : text));

function App() {
  const [s, setS] = useState({ ...state });
  const [empty, setEmpty] = useState(false);
  useEffect(() => {
    listeners.add(setS);
    return () => void listeners.delete(setS);
  }, []);
  const lang = s.result && s.result.structuredContent && typeof s.result.structuredContent.card === "string" ? s.result.structuredContent.card : "";
  useEffect(() => setEmpty(false), [lang]);
  if (s.cancelled) return h("div", { className: "sc-quiet" }, "Cancelled.");
  if (!s.result) return h("div", { className: "sc-quiet" }, "Working…");
  const fallback = h(Plain, { text: textOf(s.result) || "Done." });
  if (!lang || empty) return fallback;
  return h(
    Guard,
    { key: lang, fallback },
    h(Renderer, { response: lang, library, isStreaming: false, toolProvider: null, publishObservability: false, onParseResult: (r) => (r && !r.root ? setEmpty(true) : undefined) }),
  );
}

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

createRoot(document.getElementById("card")).render(h(App));

request("ui/initialize", { appInfo: { name: "sochen-connector-card", version: "1" }, appCapabilities: {}, protocolVersion: PROTOCOL }).then(
  (result) => {
    const context = result && typeof result === "object" ? result.hostContext : undefined;
    applyContext(context);
    update({ canOpenLinks: Boolean(result && result.hostCapabilities && result.hostCapabilities.openLinks) });
    notify("ui/notifications/initialized", {});
    watchSize();
  },
  () => undefined,
);
