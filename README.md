# sochen-connector

Lets an agent sign people into their apps and act for them, safely, using code you run yourself. Open source, no broker in between: sign-in is OAuth straight to each app's own authorization server, and tokens are sealed in your own database.

It has two kinds of app in one reviewed catalog:

- **MCP apps** (50 of them, among them Notion, Todoist, Linear, Cal.com, Razorpay and Zerodha Kite): remote MCP servers. Used through an adapter for [eve](https://eve.dev).
- **API apps** (6 so far: Gmail, Google Calendar, Google Drive, Google Sheets, Outlook and Slack): apps with an ordinary REST API and no MCP server. The catalog entry pins the API's origin and lists typed tools (name, schema, risk, a request builder). Any agent app can use them, through a plain SDK or a gateway.

When an agent uses an app the person hasn't signed into, the person gets a sign-in link. Every call goes through the same approval policy, rate limits and audit log, whichever kind of app it is.

Ways to use it:

1. **eve adapter** (MCP apps), below.
2. **Plain SDK** for any framework: `connector.tools()`, `connector.call()`, formatters for OpenAI, Anthropic and the Vercel AI SDK.
3. **Gateway**: one MCP Streamable HTTP address in front of everything a person has connected, for any MCP client. It is also an MCP Apps server, so hosts that draw MCP Apps show each result as a card.

Every answer and every approval of an API app comes with a **card**: a small tree of fixed components drawn by the connector from the typed data, never written by a model, so it costs no model tokens. See [Cards and previews](#cards-and-previews).

Not in 0.6: MCP apps through the SDK or gateway (they work through eve only; `call()` answers `unsupported`), and a hosted version.

## Quick start with eve

```sh
npm install sochen-connector postgres
```

```ts
// lib/connector.ts: one shared instance
import postgres from "postgres";
import { createConnector, createHandlers, PostgresStore } from "sochen-connector";

const store = new PostgresStore(postgres(process.env.DATABASE_URL!));
await store.migrate();

export const connector = createConnector({
  baseUrl: "https://app.example.com",
  keys: { current: "2026-12", keys: { "2026-12": process.env.CONNECTOR_KEY! } }, // base64 of 32 random bytes
  store,
  hooks: { isActive: (p) => isAccountActive(p.id) }, // frozen or deleted accounts get no tokens
});

export const handlers = createHandlers(connector, {
  resolvePrincipal: async (req) => {
    const session = await sessionFrom(req); // your own auth
    return session ? { issuer: "my-app", id: session.userId } : null;
  },
  describePrincipal: (p) => emailOf(p.id), // shown on the "Connect Notion to <account>?" page
});
```

```ts
// agent/connections/apps.ts
import { connectorConnections } from "sochen-connector/eve";
import { connector } from "../../lib/connector";
export default connectorConnections(connector);
```

```ts
// app/api/connector/[...path]/route.ts (Next.js; any framework that gives you a Request works)
import { handlers } from "@/lib/connector";
export const GET = handlers.handle, POST = handlers.handle;
```

Generate a key with `openssl rand -base64 32`.

### Running it

- **Upkeep.** Call `connector.maintain({ budgetMs })` from a cron job or a scheduled function, as often as every minute if you like. It works the queue of token revocations and purges old rows within the time you give it. Rows are claimed and purges skip rows another worker holds, so several instances or overlapping cron runs don't repeat each other's work. (`processRevocations()` and `purge()` are still there if you want them separately.)
- **Rotating a key.** Add a new key id and make it `current`, call `connector.reseal()`, and drop the old key only when `remaining` in its answer (and `health().underOtherKey`) is 0. Queued revocations and open sign-ins are not re-sealed; they drain on their own within about a day and 15 minutes.
- **Health.** `await connector.health()` says whether the store answers, whether the key ring works, how many revocations are queued and how old the oldest is, how many records are still under a non-current key, and which issuers' circuit breakers are open. Use `ok` for a readiness probe.
- **Events.** Pass `onEvent` to see refresh failures (with the class of cause: `network`, `timeout`, `http_status` with the status, `invalid_grant`, `invalid_client`, `blocked`, `breaker_open`), revocation outcomes, breaker changes and store errors. Events never hold a token, a code, a secret, a person's id or text a server sent.
- **Providers that misbehave.** Discovery results are cached for 60 seconds, and an issuer that can't be reached three times in a row is refused quickly for 30 seconds, then given one trial call. Only that issuer is affected. After a failed refresh this process waits (2 seconds, doubling to 5 minutes, or as long as the server's `Retry-After` says) before asking again for that grant. Tune the first with `discovery: { cacheTtlMs, breakerThreshold, breakerCooldownMs }`. If a provider forgets this host's registration while signing people in, `connector.resetClient(appId)` makes the next sign-in register again.
- **Database settings.** Give `postgres` a `connect_timeout`, a `statement_timeout` (through `connection`), and a pool size that leaves room for refreshes while other work runs, for example `postgres(url, { max: 10, connect_timeout: 10, connection: { statement_timeout: 15000 } })`. Leases are judged by the database's clock; pass `new PostgresStore(sql, { clock: "caller" })` only in tests that fake time.

## API apps and the plain SDK

```ts
const connector = createConnector({
  baseUrl: "https://app.example.com",
  keys, store,
  // Your own OAuth client for each provider: see "What to configure per provider".
  clients: { google: { id: process.env.GOOGLE_CLIENT_ID!, secret: process.env.GOOGLE_CLIENT_SECRET! }, slack: { /* ... */ } },
});
const handlers = createHandlers(connector, { resolvePrincipal, describePrincipal });
// Route handlers.handle(request) for the paths below.

const tools = await connector.tools(person);             // tools of the apps this person has connected
const rows = await connector.available(person);         // directory for a "connectors" page
const result = await connector.call(person, { app: "gmail", tool: "find_threads", input: { query: "from:ana" } });
```

`tools(principal, { connect? })` returns `{ app, tool, name: "<app>__<tool>", description, risk, kind, inputSchema, hasCard }[]`. `hasCard` says whether a call can come back with a card. With `connect: true` an unconnected app gets a `connect_<app>` pseudo-tool that answers with a sign-in link.

`available(principal)` returns one row per app: `id, name, description, icon, iconUrl?, category, kind ("mcp" | "api"), risk, status, url?`. `status` is `connected`, `available` (`url` signs in) or `needs_setup` (`url` is the page where the person saves their own OAuth client). An app is left out only when neither you nor the person may provide a client.

`call(principal, { app, tool, input?, approval? })` returns one of:

| status | meaning |
| --- | --- |
| `ok` | `result`, shaped and capped (60,000 characters); `truncated` when clipped; `card` when the tool has one |
| `needs_approval` | `request.approveUrl` is the person's page; `request.preview` is the card of exactly what will happen; nothing was sent |
| `needs_sign_in` | `url` signs the person in |
| `needs_setup` | `url` is the page for their own OAuth client |
| `denied` | policy said no (`reason`) |
| `error` | a machine `code`, never the provider's text; `retryable` |

**Approval.** A `read` tool runs. Anything else, and always any `message` or `money` tool, answers `needs_approval`. The person approves at `<baseUrl>/api/connector/approve/<id>`, a page of this library that needs their own session (`resolvePrincipal`) and a form nonce; an approval is tied to the person, app, tool and exact input, lasts 15 minutes and works once. The agent then repeats the call with `approval: { id }`. The agent cannot approve: the SDK never does it on its own. If your UI shows its own dialog, `createToolRunner(connector, person, { confirm })` calls `confirm(request)` and only a true answer from you approves.

Formatters, without extra dependencies: `toOpenAITools(tools)` (Chat Completions; `{ format: "responses" }` for the Responses API), `toAnthropicTools(tools)`, `toAiSdkTools(connector, person, { confirm?, connect? })` (a tool map shaped for the Vercel AI SDK) and `createToolRunner` to run what the model asks for.

### The apps

| app | risk | what it can do (and never does) |
| --- | --- | --- |
| `gmail` | message | search, read, draft, label, trash, send. No delete forever, filters, forwarding or settings. |
| `google-calendar` | act | list, read, check availability, create, update, respond. Guests are never emailed. |
| `google-drive` | act | search, read text, create text files and folders, copy, move. No delete or sharing. |
| `google-sheets` | act | find, read, append and update values (as typed text, so formulas can't run). |
| `outlook` | message | mail, calendar and tasks: search, read, draft, send, reply, create. No delete, rules or forwarding. |
| `slack` | message | search, read channels and threads, react, remind, post, schedule. No delete or admin. |

### Bring-your-own client, and what to configure per provider

OAuth providers need a client (id and secret) for this host. Resolution, per person: **their own saved client**, else **your `clients`**, else the app is listed as `needs_setup`. Setting up their own client lets a person use Google, Microsoft or Slack with their own project or app, so nobody has to pass the provider's review on their behalf. A person saves it on the connector's page `/api/connector/client?provider=google` (session-bound, with a CSRF nonce); it is sealed per person and provider, never appears in the audit trail, events or logs, and the secret is never shown again. The page lists the exact redirect address and step-by-step help for the provider. A grant remembers which client made it; refresh and revoke use that client, and when the person changes or deletes their own client their grants for that provider are revoked and they sign in again. Turn this off with `allowPersonalClients: false`, or restrict it with `allowPersonalClients: ["slack"]`.

Register this redirect address with every provider: `<baseUrl>/api/connector/callback` (set `callbackPath` to change it). Other paths, all relative to `baseUrl` and configurable: `/api/connector/start`, `/api/connector/connect?app=<id>`, `/api/connector/client?provider=<name>`, `/api/connector/approve/<id>`.

| provider | apps | scopes to enable | what verification means |
| --- | --- | --- | --- |
| `google` | gmail, google-calendar, google-drive, google-sheets | gmail.modify; calendar.calendarlist.readonly, calendar.events, calendar.freebusy; drive; spreadsheets, drive.metadata.readonly | **Gmail and Drive scopes are restricted.** Using them for the public needs Google's app verification and a security assessment. Until then a client works only for the people listed as test users (up to 100) and, while its publishing status is Testing, its refresh tokens expire after 7 days. This is the reason bring-your-own exists: a person can run their own project for themselves. Calendar and Sheets (without Drive search) need only sensitive-scope verification. |
| `microsoft` | outlook | offline_access, Mail.ReadWrite, Mail.Send, Calendars.ReadWrite, Tasks.ReadWrite | Works for any work or personal account in a multi-tenant registration; publisher verification is recommended for public use, and some organisations require admin consent. Microsoft has no revocation endpoint: disconnecting deletes the grant here only. |
| `slack` | slack | user scopes: search:read, channels/groups/im/mpim:read and :history, users:read, chat:write, reactions:write, reminders:write | An app can be installed in its own workspace without review; distributing it publicly needs Slack's directory review. Slack apps here use a client secret (not PKCE): Slack's PKCE is opt-in per app and drops the secret. |

`npm run catalog:check` validates API apps statically (https origins, scopes, schemas) and sends nothing to their providers.

### API-key apps

A catalog entry may use `auth: { type: "apiKey", header | query, help }`. The person pastes the key on the connector's own page (session-bound), it is sealed, and it is never typed into chat.

### Writing an API app

One file in `src/catalog/apps/`: `kind: "api"`, a pinned `baseUrl`, optional `extraOrigins`, `auth`, and tools made with `defineApiTool({ name, description, risk, input (zod), request(input) => ({ method, path, query?, body? }), shape?, summarize?, card?, preview? })`. `card(result, input)` draws the shaped answer; `preview(input)` draws what a write will do, from its input only (see below). A builder returns a path, not a URL: it cannot name another host, only an origin the entry lists. Only the `range` and `prefer` headers can be set. Describe each tool in your own words and note the provider's docs URL in the file.

## Cards and previews

A card is plain JSON: `{ type: "Card", title, source?, children }`, built from eleven components and nothing else.

| component | arguments |
| --- | --- |
| `Card` | title, children, source? |
| `Section` | title, children (no sections inside) |
| `Stat` | label, value, note? |
| `Table` | columns, rows, note? |
| `List` | items (Item, Message, Event, File or Link), note? |
| `Item` | title, subtitle?, meta?, link? |
| `Message` | from, to, date, subject, body, cc?, bcc? |
| `Event` | title, when, where?, attendees?, link? |
| `File` | name, kind, modified?, link? |
| `Callout` | tone (info, success, warning, danger), title, text? |
| `Link` | label, url (https only) |

Every tool of the six API apps has one. Reads draw their answer (a list of mail, an event, a range of cells); anything that changes something draws a **preview** for its approval and a "Done" card after it ran.

```ts
const r = await connector.call(person, { app: "google-calendar", tool: "list_events", input: {} });
if (r.status === "ok" && r.card) show(r.card);
if (r.status === "needs_approval") showApproval(r.request.preview, r.request.approveUrl);

import { toText, toCardHtml, toOpenUILang, cardForResult, cardLibrarySpec, cardPrompt, CARD_CSS } from "sochen-connector";
toText(card);        // plain text, for SMS, a terminal, a chat without rich content
toCardHtml(card);    // escaped, script-free HTML; put CARD_CSS on the page
toOpenUILang(card);  // OpenUI Lang, for a host that renders it
cardForResult(r, { appName: "Google Calendar" }); // a card for any status: approval, sign-in, setup, denied, error
```

**Drawn from data, deterministically.** A tool's `card` gets the shaped result (already cut to size, token removed) and the input; a `preview` gets the validated input and nothing else. Neither sees the clock, the locale or a model. Every card passes one gate, `cleanCard`, before it is shown or serialized: unknown components and fields are dropped, text is made plain (no control or direction-changing characters) and cut to size, and links must be https without credentials.

**Previews show what will run.** The preview is drawn from the exact input the approval is sealed with, read back from the sealed text, on the approval page and in `request.preview` alike, so it cannot differ from what runs. Every value of the input appears (a test checks this for every write tool), lists such as guests and labels one per row. When something still has to be cut to fit (a very long text, more rows than a card holds) the card opens with "Not all of it fits here", and the approval page shows the exact request (JSON, under the card) open instead of folded; a request too long to show in full there (over 200,000 characters) cannot be approved on that page. What the input does not say is stated instead of guessed: a reply's recipients come from the original message, a saved draft's text is in Gmail. Invisible or direction-changing characters in the input get a warning. A tool without its own preview shows every field by name.

**For hosts that render OpenUI Lang.** `cardLibrarySpec` is the component set as a library spec (`{ root: "Card", components: [{ name, description, props (zod), signature }] }`): register one component per entry and render what `toOpenUILang` writes. Every value is written as a JSON string literal with `<`, `>`, `]`, backtick and line separators escaped, so text can never end a string or start a statement, a comment, a fence or a marker. `cardPrompt` (about 760 characters, under 250 tokens) describes the grammar and components for a host that lets a model write cards of its own.

## Use it inside Claude, ChatGPT and Slack (MCP Apps)

The gateway is an MCP Apps server. Add its address to any client that takes a remote MCP server (in a chat app, as a custom connector) and authenticate it with your own `resolvePrincipal`.

- Every tool with a card names the UI resource `ui://sochen-connector/card` in `_meta.ui.resourceUri`, with `visibility: ["model"]`: only the model may call tools, never the card.
- Every such result carries its card (a `CardSpec`) in `_meta["sochen-connector/card"]`. Hosts give `_meta` to the card app and not to the model, so the model reads the answer once, in `content`, as before. A host that draws MCP Apps shows the card in a sandboxed iframe; any other client shows `content`.
- The resource (`text/html;profile=mcp-app`, about 16 KB) is one self-contained document: the app (10 KiB, the connector's own code, no dependencies) and its styles are inlined, nothing is fetched, and it declares no connect, resource, frame or base-URI domains. Its own content security policy is `default-src 'none'` with the inlined script and stylesheet allowed by hash.
- The card app does four things: the MCP Apps handshake, drawing the card (cleaned again with the same `cleanCard`, built as elements whose text is set as text), reporting its size, and asking the host to open a link the person clicks (`ui/open-link`; links have no `href` of their own, and when the host does not open links the address is shown as text). It never calls a tool, sends a message, updates the model's context, stores anything or loads anything. **It cannot approve.** An approval card links to the connector's approval page, where the person approves in their own session.
- Colours follow the host's theme variables when it sends them, and the light or dark preference otherwise.

The card app is built from `app/card-app.js` with `npm run cards:build` (esbuild; the build fails if the bundle pulls in any file but the app, `src/cards/spec.ts`, `src/cards/view.ts` and `src/api/shape.ts`, or contains a network call, navigation, markup from a string, code from text, storage, an address or a tool-call method) and committed as `src/cards/app.generated.ts`; CI runs `npm run cards:build -- --check`. OpenUI Lang stays the format for hosts that render cards themselves (`toOpenUILang`, `cardLibrarySpec`).

## Gateway

```ts
import { createGateway } from "sochen-connector";
const mcp = createGateway(connector, { resolvePrincipal: (req) => personFromYourAuth(req), allowedOrigins: [] });
// Serve it at e.g. POST /mcp: `return mcp(request)`.
```

One MCP Streamable HTTP endpoint (stateless, JSON responses) that lists a person's connected API apps as `<app>__<tool>` tools and runs them through the same policy. A call that needs approval answers with the approval link; the model passes the `approval_id` back only after the person approved at the connector's page.

**Authentication is yours.** The gateway has no accounts or tokens of its own: whoever `resolvePrincipal(request)` returns is the person whose connected apps are exposed. Put real authentication there (for example verify your own OAuth bearer token) and publish it with a `challenge` for `WWW-Authenticate`. A request that returns null gets 401. A request with an `Origin` header that is not in `allowedOrigins` gets 403 (browsers' DNS-rebinding defence). With `offerConnect: true` unconnected apps appear as `connect_<app>` tools. Using the gateway from eve means adding it as one MCP connection; eve's adapter itself exposes MCP apps only. The gateway also serves the card app: see [MCP Apps](#use-it-inside-claude-chatgpt-and-slack-mcp-apps).

## Security model, in short

- **Sign-in goes to the right person.** The sign-in link eve shows is this library's own `/start` page, never the app's URL. `/start` and the callback both ask your `resolvePrincipal` who is in the browser and refuse anyone but the person who started it. With no session in the browser, the page says who's being connected and asks for a click, and a `__Host-` cookie nonce ties the click to that browser. This stops someone sending a victim a link that connects the victim's Notion to the attacker's agent.
- **Servers are pinned.** Each catalog entry pins the app's issuer. Discovery must find that exact issuer, the catalog's resource, and endpoints on the issuer's origin (or an origin the entry lists). When a server sends `iss` (RFC 9207) it is required and checked. The validated endpoints are stored with the grant, and a change means signing in again.
- **OAuth 2.1:** PKCE S256 only, resource indicators (RFC 8707), single-use `state` that expires in 15 minutes and is stored hashed, exact redirect URI, self-registration or a client ID metadata document. Redirects are never followed on a request that carries credentials.
- **Tokens at rest:** AES-256-GCM with a key derived per record (HKDF), a versioned key ring, and a length-prefixed context binding each blob to the person, app, server address and issuer.
- **Outbound requests** (discovery, registration, token, revoke) go only to public addresses over https: every resolved address is checked, the connection is pinned to a checked address, and sizes and times are capped. Note that eve makes its own connections to the MCP servers.
- **Approval floor.** `read` tools the catalog lists run freely. Anything else asks on every call. `money` and `message` always ask, whatever a host hook, a server annotation or a config option says, and are denied when the decision can't be written to the audit log. Your hook can only make a decision stricter; if it throws, hangs or returns nonsense the call is denied.
- **Refresh** takes a short lease and compare-and-sets the result, so concurrent calls refresh once and a delete can't be undone by an in-flight refresh. No database transaction stays open across a network call. If the write that saves a refreshed token fails, it is retried within the lease before anything is given up.
- **Revocation is queued before the grant is deleted,** so a crash can't leave live tokens that nothing will revoke. If the queue can't be written, the disconnect fails and the grant stays.
- **API apps** (0.5) send requests only to the entry's pinned origin (and listed extras), over public https, with no redirects, a 6 MiB read cap and a 20-second limit. Provider errors are reduced to a code. Deletes, sharing, forwarding and account settings are not tools at all.
- **Cards** are drawn by the connector from data, never by a model. Previews come from the sealed input of the approval. The card app in an MCP Apps host runs under a `default-src 'none'` policy, loads nothing and cannot call tools or approve.
- **Audit** records the event, app, tool, risk and decision. Never tokens, arguments, query strings or server error text.
- **Rate limits** cap sign-ins and client registrations per person, per server and overall.

See [SECURITY.md](SECURITY.md) and [docs/DESIGN.md](docs/DESIGN.md).

## Adding an app to the catalog

One file per app in `src/catalog/apps/<id>.ts`, listed in `src/catalog/index.ts`. Changes there need an owner's review (see `.github/CODEOWNERS`). Neither users nor the model can add apps at run time.

```ts
export const notion: CatalogAppInput = {
  id: "notion",                        // [a-z0-9-], unique; also the eve connection name
  name: "Notion",
  url: "https://mcp.notion.com/mcp",   // https, a literal string
  issuer: "https://mcp.notion.com",    // exactly the "issuer" in the server's metadata
  resource: "...",                     // only if the server's advertised resource differs from url
  endpointOrigins: ["https://api.example.com"], // only if its endpoints live on another origin
  description: "Notion: search, read and edit pages and databases.",
  risk: "act",                         // "read" | "act" | "money" | "message"
  tools: { search: "read" },           // listed tools only; may pin { risk, sha256 } of the definition
  scopes: ["default"],                 // only what the server lists
  homepage: "https://www.notion.so",
};
```

Pick the risk by what the worst tool can do: `money` if it can spend, `message` if it can send to other people, `act` if it changes data, `read` only if nothing it does changes anything. A tool you don't list counts as at least `act`. Run `npm run catalog:check` before opening a pull request: it probes the server and fails on a wrong pin, missing S256, or no way to register.

## Development

```sh
npm install
npm run typecheck && npm test && npm run build
npm run catalog:check   # probes the real servers; also runs nightly in CI
```

Tests run the whole sign-in against in-process mock authorization and MCP servers, and run the Postgres store's real SQL against PGlite.

Licensed under Apache-2.0.
