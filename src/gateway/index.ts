import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { CallToolRequestSchema, ErrorCode, ListResourcesRequestSchema, ListResourceTemplatesRequestSchema, ListToolsRequestSchema, McpError, ReadResourceRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import type { Connector } from "../connector.js";
import { toOpenUILang } from "../cards/lang.js";
import { CARD_RESOURCE_META, CARD_RESOURCE_MIME_TYPE, CARD_RESOURCE_URI, cardResourceHtml } from "../cards/resource.js";
import { toText } from "../cards/text.js";
import { cardForResult } from "../sdk/cards.js";
import { parseToolName } from "../sdk/format.js";
import type { CallResult, ToolDescriptor } from "../sdk/index.js";
import type { Principal } from "../types.js";
import { assertPrincipal } from "../types.js";
import { withTimeout } from "../util.js";

export interface GatewayOptions {
  /**
   * Who is calling: the host's own authentication of the MCP client (for example its OAuth bearer token).
   * Return null for an unauthenticated request; the gateway answers 401. The gateway does no authentication
   * of its own: whatever this returns is the person whose connected apps are exposed.
   */
  readonly resolvePrincipal: (request: Request) => Principal | null | Promise<Principal | null>;
  /** The `WWW-Authenticate` value for a 401 (for example `Bearer resource_metadata="https://app.example.com/.well-known/oauth-protected-resource"`). Default `Bearer`. */
  readonly challenge?: string;
  /** Browser origins allowed to call the gateway. A request that carries an `Origin` header not listed here is refused (DNS-rebinding guard). Native agent clients send none. Default: none. */
  readonly allowedOrigins?: readonly string[];
  /** Also list a `connect_<app>` tool for each app the person has not connected. Default false. */
  readonly offerConnect?: boolean;
  /** Reported to MCP clients. Default "sochen-connector". */
  readonly name?: string;
  readonly version?: string;
}

const HOST_TIMEOUT_MS = 5_000;
const JSON_HEADERS = { "content-type": "application/json", "cache-control": "no-store", "x-content-type-options": "nosniff" } as const;

const reject = (status: number, message: string, extra: Record<string, string> = {}) =>
  new Response(JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message }, id: null }), { status, headers: { ...JSON_HEADERS, ...extra } });

/** Every tool that can need approval carries one optional argument: the id of the approval the person gave. It cannot approve anything by itself. */
function withApprovalArgument(t: ToolDescriptor) {
  if (t.risk === "read" || t.kind === "connect") return t.inputSchema;
  const props = { ...((t.inputSchema.properties as Record<string, unknown> | undefined) ?? {}), approval_id: { type: "string", description: "Only after the person has approved this exact call at the link you were given: the approval id from that answer." } };
  return { ...t.inputSchema, properties: props };
}

/**
 * What a tool says about its card, for MCP Apps hosts: which UI resource draws its results, and that only
 * the model may call it. The card app is never allowed to call a tool, so nothing in an iframe can start
 * a read, a write or an approval.
 */
const CARD_TOOL_META = Object.freeze({ ui: Object.freeze({ resourceUri: CARD_RESOURCE_URI, visibility: Object.freeze(["model"]) }), "ui/resourceUri": CARD_RESOURCE_URI });

/** The card of an answer in the two forms a host can show: OpenUI Lang for the card app, and plain text. Nothing when there is no card. */
function drawn(result: CallResult, appName: string | undefined): { card: string; text: string } | undefined {
  try {
    const card = cardForResult(result, appName ? { appName } : {});
    return card ? { card: toOpenUILang(card), text: toText(card) } : undefined;
  } catch {
    return undefined;
  }
}

function present(result: CallResult, name: string, appName?: string): { isError?: boolean; content: { type: "text"; text: string }[]; structuredContent?: Record<string, unknown> } {
  // `content` is what the model reads, and what a client without cards shows. `structuredContent` is for the host and the card app.
  const view = drawn(result, appName);
  const text = (t: string, structured: Record<string, unknown>, isError = false) => ({ ...(isError ? { isError: true } : {}), content: [{ type: "text" as const, text: t }], ...(view || Object.keys(structured).length > 1 ? { structuredContent: { ...structured, ...view } } : {}) });
  switch (result.status) {
    case "ok":
      // With a card the result rides along too, for clients that hand the model `structuredContent` in place of `content`.
      return text(JSON.stringify(result.result), view ? { status: "ok", result: result.result } : { status: "ok" });
    case "needs_approval":
      // Approval is the person's, at a page on the host tied to their session: the agent can only wait and repeat the call.
      return text(
        `This needs the person's approval before it runs: ${result.request.summary}. Ask them to open ${result.request.approveUrl} and approve it. When they say they have, call ${name} again with the same arguments and approval_id "${result.request.id}". You cannot approve it yourself.`,
        { status: "needs_approval", approval_id: result.request.id, approve_url: result.request.approveUrl, summary: result.request.summary },
      );
    case "needs_sign_in":
      return text(`The person has not connected this app. Ask them to open ${result.url} to connect it, then try again.`, { status: "needs_sign_in", url: result.url });
    case "needs_setup":
      return text(`This app needs a one-time setup by the person at ${result.url}. Ask them to open it, then try again.`, { status: "needs_setup", url: result.url });
    case "denied":
      return text(`Not allowed (${result.reason}).`, { status: "denied", reason: result.reason }, true);
    case "error":
      return text(`${result.message} (${result.code})`, { status: "error", code: result.code, retryable: result.retryable }, true);
  }
}

/**
 * One MCP endpoint (Streamable HTTP) in front of a person's connected apps. A fetch handler: give it a
 * `Request`, get a `Response`. Tools are named `<app>__<tool>`, only for apps the person has connected, and
 * every call goes through the same policy as `connector.call`. A call that needs approval answers with a
 * message telling the agent the person must approve at a link on this host; the agent cannot approve it.
 *
 * It is also an MCP Apps server. Tools that have a card name the `ui://sochen-connector/card` resource, and
 * their results carry the card as `structuredContent.card` (OpenUI Lang) with a plain-text `text` beside
 * it, so a host that draws MCP Apps shows the card in a sandboxed iframe and any other client reads the
 * text. The card app shows and links; it cannot call tools and it cannot approve.
 */
export function createGateway(connector: Connector, options: GatewayOptions): (request: Request) => Promise<Response> {
  const allowed = new Set(options.allowedOrigins ?? []);
  return async (request) => {
    const origin = request.headers.get("origin");
    if (origin !== null && !allowed.has(origin)) return reject(403, "Origin not allowed.");
    let principal: Principal | null;
    try {
      principal = await withTimeout(Promise.resolve(options.resolvePrincipal(request)), HOST_TIMEOUT_MS);
      if (principal) assertPrincipal(principal);
    } catch {
      return reject(401, "Unauthorized.", { "www-authenticate": options.challenge ?? "Bearer" });
    }
    if (!principal) return reject(401, "Unauthorized.", { "www-authenticate": options.challenge ?? "Bearer" });
    const who = principal;

    const server = new Server({ name: options.name ?? "sochen-connector", version: options.version ?? "0.6.0" }, { capabilities: { tools: {}, resources: {} } });
    server.setRequestHandler(ListToolsRequestSchema, async () => {
      const tools = await connector.tools(who, { connect: options.offerConnect === true });
      return { tools: tools.map((t) => ({ name: t.name, description: t.description, inputSchema: withApprovalArgument(t) as { type: "object" }, ...(t.hasCard || t.kind === "connect" ? { _meta: CARD_TOOL_META } : {}) })) };
    });
    // The one UI resource: the card app, the same for everyone, with nothing of the person in it.
    const resource = { uri: CARD_RESOURCE_URI, name: "card", title: "Card", description: "Draws the cards of tool results and approval previews. It shows and links; it cannot call tools or approve anything.", mimeType: CARD_RESOURCE_MIME_TYPE, _meta: CARD_RESOURCE_META };
    server.setRequestHandler(ListResourcesRequestSchema, async () => ({ resources: [resource] }));
    server.setRequestHandler(ListResourceTemplatesRequestSchema, async () => ({ resourceTemplates: [] }));
    server.setRequestHandler(ReadResourceRequestSchema, async (req) => {
      if (req.params.uri !== CARD_RESOURCE_URI) throw new McpError(ErrorCode.InvalidParams, "Resource not found.");
      return { contents: [{ uri: CARD_RESOURCE_URI, mimeType: CARD_RESOURCE_MIME_TYPE, text: cardResourceHtml(), _meta: CARD_RESOURCE_META }] };
    });
    server.setRequestHandler(CallToolRequestSchema, async (req) => {
      const parsed = parseToolName(req.params.name);
      if (!parsed) return present({ status: "error", code: "tool_unknown", message: "That tool does not exist.", retryable: false }, req.params.name);
      const { approval_id, ...input } = (req.params.arguments ?? {}) as Record<string, unknown>;
      // Only a tool the person actually has can run: a name for an app they haven't connected gets the sign-in answer, not a guess.
      const result = await connector.call(who, { ...parsed, input, ...(typeof approval_id === "string" ? { approval: { id: approval_id } } : {}) });
      return present(result, req.params.name, connector.catalog.find((a) => a.id === parsed.app)?.name);
    });

    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    await server.connect(transport);
    try {
      return await transport.handleRequest(request);
    } finally {
      // Stateless: one server per request, and nothing outlives it.
      void server.close().catch(() => undefined);
    }
  };
}
