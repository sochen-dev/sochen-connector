# sochen-connector

Lets an agent sign people into their apps and act for them, safely, using code you run yourself.

It keeps a short, reviewed catalog of remote MCP servers (50 apps, among them Notion, Todoist, TickTick, Airtable, Zomato, Linear, Cal.com, Razorpay and Zerodha Kite). The agent sees all of them. When it uses one the person hasn't signed into, the person gets an in-chat sign-in link, and the turn carries on once they're done. Every call goes through an approval policy. Tokens are sealed and stored in your own database. There is no broker in between: sign-in is OAuth 2.1 straight to each app's own authorization server.

v0.2 ships the core library, an adapter for [eve](https://eve.dev), a Postgres store, the catalog (50 apps as of v0.4) and a nightly catalog health check. It does not yet have a gateway mode, a plain SDK for other frameworks, apps without MCP, or a hosted version.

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

## Security model, in short

- **Sign-in goes to the right person.** The sign-in link eve shows is this library's own `/start` page, never the app's URL. `/start` and the callback both ask your `resolvePrincipal` who is in the browser and refuse anyone but the person who started it. With no session in the browser, the page says who's being connected and asks for a click, and a `__Host-` cookie nonce ties the click to that browser. This stops someone sending a victim a link that connects the victim's Notion to the attacker's agent.
- **Servers are pinned.** Each catalog entry pins the app's issuer. Discovery must find that exact issuer, the catalog's resource, and endpoints on the issuer's origin (or an origin the entry lists). When a server sends `iss` (RFC 9207) it is required and checked. The validated endpoints are stored with the grant, and a change means signing in again.
- **OAuth 2.1:** PKCE S256 only, resource indicators (RFC 8707), single-use `state` that expires in 15 minutes and is stored hashed, exact redirect URI, self-registration or a client ID metadata document. Redirects are never followed on a request that carries credentials.
- **Tokens at rest:** AES-256-GCM with a key derived per record (HKDF), a versioned key ring, and a length-prefixed context binding each blob to the person, app, server address and issuer.
- **Outbound requests** (discovery, registration, token, revoke) go only to public addresses over https: every resolved address is checked, the connection is pinned to a checked address, and sizes and times are capped. Note that eve makes its own connections to the MCP servers.
- **Approval floor.** `read` tools the catalog lists run freely. Anything else asks on every call. `money` and `message` always ask, whatever a host hook, a server annotation or a config option says, and are denied when the decision can't be written to the audit log. Your hook can only make a decision stricter; if it throws, hangs or returns nonsense the call is denied.
- **Refresh** takes a short lease and compare-and-sets the result, so concurrent calls refresh once and a delete can't be undone by an in-flight refresh. No database transaction stays open across a network call. If the write that saves a refreshed token fails, it is retried within the lease before anything is given up.
- **Revocation is queued before the grant is deleted,** so a crash can't leave live tokens that nothing will revoke. If the queue can't be written, the disconnect fails and the grant stays.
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
