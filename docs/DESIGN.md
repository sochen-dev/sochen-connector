# sochen-connector: design (v0.1)

**Promise.** Any agent can sign people into their apps and act for them safely, using open code you run yourself.

v0.1 is the core library, an eve adapter, a Postgres store, a five-app catalog and a catalog health check. Gateway mode, a plain SDK, apps without MCP and a hosted version come later (see "Not in v0.1").

## 1. What it does

1. **Catalog.** A curated list of remote MCP servers. Each entry carries a risk level and a short description the agent sees.
2. **Sign-in.** OAuth 2.1 against each server's own authorization server, with no broker in between:
   - PKCE S256;
   - dynamic client registration (RFC 7591), or a client ID metadata document where the server supports one;
   - resource indicators (RFC 8707).

   Tokens are sealed and kept in the host's database.
3. **Policy.** Each tool call gets an approval decision from the app's risk level plus host hooks (frozen accounts, scoped sub-agents and so on).
4. **Audit.** An append-only record of every sign-in, refresh, revoke, delete and acting call. It never holds tokens or tool arguments.
5. **eve adapter.** One `defineDynamic` connection set. The agent sees every catalog app; using one the person hasn't signed into starts eve's in-chat sign-in, and the turn resumes after it.

## 2. Package layout

```
src/
  catalog/        schema (zod), loader, apps/*.ts (one file per app)
  crypto/         sealing with a versioned key ring
  net/            safe fetch (public addresses only, every hop)
  oauth/          discovery, registration, authorize URL, code exchange, refresh, revoke
  policy/         risk to approval decision, host hooks
  store/          Store interface, MemoryStore, PostgresStore + migrations/
  audit/          event types, writer
  connector.ts    createConnector({...}): the core object the adapters use
  eve/            eve adapter (subpath export "sochen-connector/eve")
  http/           callback handler (framework-free: Request -> Response)
scripts/catalog-check.ts   probes every catalog server, writes a report
```

- ESM, TypeScript strict, Node >= 22.
- `eve` is an optional peer dependency, imported only from `src/eve/`.
- Runtime dependencies are kept minimal: `zod`, `@modelcontextprotocol/sdk` (its OAuth client helpers), `postgres`.

## 3. Catalog

`src/catalog/apps/<id>.ts` exports one entry:

```ts
{
  id: "notion",                       // [a-z0-9-], unique, also the eve connection name
  name: "Notion",
  url: "https://mcp.notion.com/mcp",  // https only
  description: "Notion: search, read and edit pages and databases.",
  risk: "act",                         // "read" | "act" | "money" | "message"
  tools?: { [toolName]: "read" | "act" | "money" | "message" },  // per-tool overrides
  scopes?: string[],                   // only when the server lists them
  icon?: string,                       // https URL
  homepage: "https://www.notion.so",
}
```

The loader validates every entry, rejects duplicates and freezes the result.

v0.1 apps, all verified on 4 Dec 2026 to advertise self-registration:

| App | Server | Risk |
|---|---|---|
| notion | https://mcp.notion.com/mcp | act |
| todoist | https://ai.todoist.net/mcp | act |
| ticktick | the URL from `eve registry view connection/ticktick` | act |
| airtable | the URL from `eve registry view connection/airtable` | act |
| zomato | https://mcp-server.zomato.com/mcp | money (ordering) |

## 4. Policy

`decide({ principal, app, toolName, effective risk }) -> "allow" | "ask" | "deny"`:

- **Effective risk:** `app.tools[toolName]`, else `app.risk`. Tool annotations from the server (such as `readOnlyHint`) can only raise risk, never lower it, because a server can lie.
- **Defaults:**
  - read: allow;
  - act: ask;
  - money and message: ask on every call. These never become "ask once" or "allow", whatever the host passes.
- **Host hook:** `hooks.decide?(input)` can make a decision stricter. If a hook returns something looser than the floor for money or message, the floor wins.
- **Mapping to eve:** "allow" becomes `"not-applicable"`, "ask" becomes `"user-approval"`, and "deny" throws. Check eve's docs (`node_modules/eve/docs/tools`, human-in-the-loop) for the exact return values and for how a denial is expressed.
- **eve's approval gotcha:** eve compiles `approval: someName` into a call. The adapter must pass a function, never an object referenced by name.

## 5. Sign-in flow with eve

eve creates a new callback URL (`hookUrl`) for every sign-in attempt, so it can't be registered as an exact redirect URI. The connector owns one fixed redirect URI, `${baseUrl}${callbackPath}` (default `/api/connector/callback`), registered per (server, redirect URI) client.

- **`getToken({ principal })`:**
  1. Load the grant for (principal.id, appId).
  2. If there is none, throw `ConnectionAuthorizationRequiredError(appId)`.
  3. If it is near expiry, refresh it inside a per-grant lock (single flight), handling rotated refresh tokens.
  4. If the refresh fails with invalid_grant, delete the grant, audit it, and throw `ConnectionAuthorizationRequiredError`.
- **`startAuthorization({ callbackUrl, principal })`:**
  1. Discover the server's metadata through the safe fetch.
  2. Get or register the client.
  3. Create a pending record with a random 32-byte `state`. It holds the PKCE verifier, principal id, appId, the authorization server's issuer, eve's `callbackUrl` and a 15-minute expiry.
  4. Return `{ challenge: { url, displayName: app.name }, resume: { pendingId } }`.
  5. `callbackUrl` must have the host's own origin (`baseUrl`); anything else is rejected, so the callback can't become an open redirect.
- **Callback handler** (`http/callback.ts`, mounted by the host at the fixed path):
  1. Look up the pending record by `state` and consume it (single use; expired means fail).
  2. If the authorization server supports RFC 9207, check `iss`.
  3. Exchange the code using the stored verifier and the fixed redirect URI.
  4. Seal the tokens and store the grant, keyed by the pending record's principal.
  5. Audit `signin_completed`.
  6. Redirect (303) to eve's stored `callbackUrl` with only `?connector=<pendingId>`. The code never reaches eve.
  7. Map a provider error (such as `access_denied`) to the same redirect with `?connector_error=<code>`.
- **`completeAuthorization({ resume, callback, principal })`:**
  - Check that `callback.params.connector === resume.pendingId`.
  - Check that the grant now exists for `principal.id` and was written by that pending record.
  - Return the token.
  - On `connector_error`, throw `ConnectionAuthorizationFailedError(appId, { reason, retryable: reason !== "access_denied" })`.
- **Verify in eve's source** (`dist/src/runtime/connections/scoped-authorization.js` and `#harness/authorization`) that the hook accepts a GET redirect and exposes the query as `callback.params`. If it doesn't, adjust and write down what you found.

## 6. Security requirements (non-negotiable)

1. **Sealing.**
   - AES-256-GCM with a random 96-bit IV and a versioned key ring: `{ current: id, keys: { id: base64 32 bytes } }`.
   - AAD is `sochen-connector/v1|<kind>|<principalId>|<appId>`, so a sealed blob can't be moved between users or apps.
   - Old key ids still open; new seals use the current key.
   - Fail closed on a missing key.
2. **Safe fetch.** It is used for discovery, registration, token, revoke and MCP traffic.
   - https only, in production.
   - Resolve DNS and refuse loopback, private, link-local, CGNAT, multicast, unspecified, IPv4-mapped IPv6 private, and metadata (169.254.169.254, fd00:ec2::254) addresses.
   - Pin the connection to the checked address (no DNS rebinding).
   - Re-check every redirect hop, with at most 5 redirects.
   - Time-out and response-size caps.
   - Sochen's `lib/connections.ts` (`publicFetch`, `assertSafeUrl`) has a version to learn from.
3. **OAuth hygiene.**
   - PKCE S256 only; state is single use and expires after 15 minutes, and is bound to the principal.
   - Exact redirect URI; send `resource` (RFC 8707).
   - Refuse metadata whose endpoints aren't https.
   - Never log tokens, codes, verifiers or client secrets.
   - Compare secrets in constant time.
4. **Revoke.** On disconnect or account deletion:
   - call the server's revocation endpoint (RFC 7009) if it has one, with best effort and a short time-out;
   - then delete the grant and any client registration that only this user used;
   - then audit.

   `deleteAllForPrincipal(principalId)` exists for account deletion.
5. **Isolation.** Every store read and write is keyed by principal id. No API returns another principal's data, and there is a test that proves it.
6. **Approval floor.** Money and message stay "ask" every time (see section 4).
7. **No secrets in errors** shown to the model or the person.

## 7. Store

The interface covers:
- clients;
- pending sign-ins, with a TTL;
- grants, with sealed tokens, expiry and scopes;
- audit (append only);
- the per-grant refresh lock.

`MemoryStore` is for tests and local work. `PostgresStore` uses `postgres` with SQL migrations in `migrations/`; tables are prefixed `connector_`. The per-grant lock is `pg_advisory_xact_lock` on a hash of (principalId, appId).

## 8. Tests

Keep tests focused on invariants, not bloat. They must cover:
- sealing round trip, tamper detection, wrong-AAD failure and old-key opening;
- the safe fetch refusing private, metadata and redirect-to-private addresses;
- state being single use, expiring and bound to its principal;
- the callback refusing a foreign `callbackUrl` origin;
- principal isolation in both stores (Postgres through PGlite or a local Postgres, if either is available; otherwise say so);
- policy floors for money and message, including a hostile host hook and a lying `readOnlyHint`;
- a full sign-in against a local mock authorization server and MCP server: discovery, registration, PKCE, exchange, refresh with rotation, revoke.

## 9. Catalog health check

`npm run catalog:check` probes each catalog URL for:
- protected-resource metadata;
- authorization server metadata;
- self-registration support (registration endpoint or client ID metadata documents);
- https endpoints.

It writes `catalog-report.json` and exits non-zero on a regression. CI runs it nightly, not on every push.

## 11. Security amendments (advisor design review, 4 Dec): these override earlier sections

Verified in eve's source (`dist/src/execution/connections/callback-route.js`): the connection callback accepts GET and exposes the query as `callback.params`. It isn't authenticated beyond its URL token, so whoever reaches a pending hookUrl decides the params it resumes with.

- **A1. Whoever is in the browser must match the pending sign-in (critical).**
  - `challenge.url` is the connector's own `${baseUrl}${startPath}?p=<pendingId>` (default `/api/connector/start`), never the authorization server's URL.
  - `/start` and the callback both call a **mandatory** host hook, `resolvePrincipal(request) -> Principal | null`. If it returns a principal that isn't the pending one, reject. If it returns null (a channel with no browser session), `/start` shows an interstitial built from the hook `describePrincipal(principal)` ("You're connecting Notion to <account>"), with an explicit Continue (a POST, CSRF-safe).
  - `/start` is single use and sets a `__Host-` cookie holding a random nonce bound to the pending record. The callback requires that nonce.
  - `/start` and the interstitial carry `Cache-Control: no-store`, `Referrer-Policy: no-referrer` and `X-Frame-Options: DENY`.
  - Each new connection fires the host hook `onConnected` so the host can notify the person.
- **A2. Mix-up and metadata trust (critical).**
  - Each catalog entry pins an `issuer`.
  - Discovery requires the RFC 8414 `issuer` to equal the pinned issuer, and the protected-resource `resource` to equal the catalog URL.
  - The authorization, token, registration and revocation endpoints must share the issuer's origin unless the catalog lists them.
  - When the server advertises `authorization_response_iss_parameter_supported`, `iss` is required and must match.
  - The validated endpoints and issuer are stored with the grant. Any drift means re-consent.
- **A3. Principal key (high).** A principal is (issuer, id). Store keys, locks and AAD all use both. App principals are rejected.
- **A4. Don't trust hook params (high).**
  - The outcome (success, or a reason code) lives in the pending record, written by the callback.
  - `completeAuthorization` reads only `connector=<pendingId>` from the params, as a lookup hint, and trusts the stored outcome, its principal and its expiry.
  - `pendingId` is distinct from `state`, and `state` is stored hashed.
- **A5. Catalog pinning (high).**
  - Catalog URLs are literal strings, never looked up at build time.
  - The resource URL and issuer are bound into the grant and the AAD, so a changed URL can't receive old tokens.
  - Add CODEOWNERS for `src/catalog/apps/`.
  - `catalog:check` fails on issuer or endpoint-origin drift.
  - End users and the model can never add catalog apps.
- **A6. Redirects (high).** Use `redirect: "error"` for every request that carries credentials or bodies (token, registration, revoke, MCP). Only GET discovery may follow up to 5 hops, each re-checked.
- **A7. Refresh (high).**
  - No database transaction is held across HTTP. Use a lease column (lease owner plus expiry, about 15 seconds) or an equivalent with a hard time-out.
  - Updates are compare-and-set on a `version` column, never upserts. Delete takes the same lease, and the `invalid_grant` delete is compare-and-set too.
  - Implement eve's `evict`.
- **A8. Approval (high).**
  - Only tools listed in the catalog with risk "read" are auto-allowed. Unknown tools are at least "act".
  - `destructiveHint` and `openWorldHint` can raise risk.
  - The catalog may pin a hash of each listed tool's name, description and input schema; a mismatch counts the tool as unknown.
  - "act" asks on every call, unless the host opts into once-per-session.
  - A hook that errors or times out means deny.
  - Uncertain: how eve binds a recorded approval to arguments across the sign-in pause. Investigate and write it down.
- **A9. Rate limits (high, now in v0.1).**
  - Per-principal caps on pending sign-ins and registrations, plus a global cap. Registration is serialized per issuer.
  - Defaults are configurable, and counters live in the store.
- **A10. Sealing (medium).**
  - Derive a per-record key with HKDF-SHA256 from the key-ring key, with a random salt stored with the record. This avoids the IV-reuse limit at scale.
  - The AAD is length-prefixed fields plus the key id.
  - Separate kinds for grant, pending (verifier) and client (secret). Client records use a server-scoped AAD, not a principal.
  - Provide `reseal()` for rotation and key retirement.
- **A11. SSRF list (medium).**
  - Block 0/8, 10/8, 100.64/10, 127/8, 169.254/16, 172.16/12, 192.0.0/24, 192.168/16, 198.18/15, 224/4, 240/4 and 255.255.255.255.
  - IPv6: block ::, ::1, fc00::/7, fe80::/10, fec0::/10, ff00::/8, ::ffff:0:0/96 (judged by the mapped v4 address), 64:ff9b::/96, 2002::/16 and fd00:ec2::254.
  - **Every** resolved address must be public.
  - Reject userinfo in URLs, and ignore proxy environment variables.
  - `allowInsecureLocalhost` is an explicit option, defaulting to false, and is used only by tests.
  - Cap streaming bodies.
- **A12. Revoke and delete (medium).**
  - Delete locally first, then best-effort revoke of the refresh and access tokens, with retries queued.
  - `deleteAllForPrincipal` also purges pending records.
  - `getToken` and the callback re-check the host hook `isActive(principal)`, which covers frozen or deleted accounts.
  - Shared client registrations are never deleted per user.
- **A13. Audit (medium).**
  - Record the event type, app, tool, risk, decision and time.
  - Never record tokens, arguments, query strings or raw server error text; use sanitized reason codes only.
  - Make retention configurable, with a purge function.
  - Pseudonymised audit (a per-user key destroyed on deletion) is planned for v0.2.
- **A14. Callback hygiene (medium).**
  - An unknown or expired `state` gets a static error page and never a redirect.
  - Validate eve's `callbackUrl` by parsed origin plus eve's connection-callback path prefix.
  - Never reflect `error_description`.
  - Use the same no-store and no-referrer headers as `/start`.
- **A15. Low.**
  - Icons are bundled or allow-listed.
  - Server tool descriptions are capped and stripped of control characters.
  - Check the granted `scope` against the requested scopes.

## 10. Not in v0.1

- Gateway mode (done in 0.5, section 13), a plain SDK (0.5), apps without MCP (0.5, API apps), rate limits (0.2).
- A hosted version.

## 12. Verified against eve (0.63.0) and implementation notes

**The callback.** In `dist/src/eve-channel/index.js`, `GET` and `POST` both route `/eve/v1/connections/:name/callback/:attemptId/:token` to `handleConnectionCallbackRequest` (`dist/src/execution/connections/callback-route.js`). It copies every query-string parameter (and, for non-GET, form-body parameters) into `{ params, method, body? }` and resumes the parked turn with it, then answers with eve's "Authorization complete" page. So a GET redirect works, and `completeAuthorization` sees the query as `callback.params`. The only authentication on that route is the URL's token: anyone who learns a pending hookUrl chooses the params. The adapter therefore reads only `params.connector` as a lookup hint and trusts the outcome the connector stored (A4). `harness/authorization.js` builds `hookUrl` from eve's callback base URL plus that route; the adapter requires its origin to equal `baseUrl` and its path to start with `/eve/v1/connections/`.

**Approvals.** A function policy may return `"not-applicable"`, `"user-approval"`, `"approved"`, `"denied"` or `{ type, reason }`. Denial is a return value, not a throw, so the adapter returns `{ type: "denied", reason }`. eve records approved tool *names* in session state (`eve.runtime.hitl.approvedTools`) and hands them to policies as `approvedTools`; the approval itself is tied to the approval request id of that one tool call (callId and input), which survives the sign-in park. Nothing binds a recorded name to arguments, so the optional `actApproval: "once"` (act only, never money or message) approves a tool name for the session regardless of arguments. The default asks every call.

**eve's `evict`.** eve calls `evict` when a server rejects a bearer. The adapter marks the access token expired so the next `getToken` refreshes, or asks for sign-in again when there is no refresh token. `expiresAt` in a token result is milliseconds since the epoch.

**Where the implementation differs from earlier sections of this document.**
- Section 4 says "deny throws"; it is a returned `{ type: "denied" }` (see above).
- Section 4's hook sentence is built as: a hook can only make a decision stricter, for every risk. Relaxing "act" is only possible through the adapter's explicit `actApproval: "once"`.
- Section 5 step 7's `?connector_error=` is not sent (A4: the stored outcome is the only source).
- Section 7's `pg_advisory_xact_lock` is replaced by the lease and version compare-and-set of A7.
- A catalog entry gained an optional `resource` (Airtable and TickTick advertise a resource that differs from the MCP URL) and `endpointOrigins` (TickTick's token endpoint is on `api.ticktick.com`, its issuer on `ticktick.com`).
- Catalog tool entries may be `risk` or `{ risk, sha256 }`. eve's approval context has no tool definition, so under eve a pinned fingerprint can't be verified and such a tool counts as unlisted ("act"); hosts that have the definition pass `fingerprint` to `decide`.
- No catalog tool overrides ship in 0.1: until tool names are verified, every tool of every app asks.

**Changes after review (what the code does now).**
- **Limits.** A person's own caps are checked first (open sign-ins, then their hourly count; for registrations their own count, then the server's). Only an attempt that passed them counts toward the global and per-server counters, so one account looping can't block everyone. Open sign-ins are those still `created` or `started`; finished ones don't count. `purge()` also deletes counters whose window has ended (`connector_counters.window_ms`, migration 002). `migrate()` runs in one transaction under an advisory lock.
- **Refresh time.** Discovery, the client lookup and the token call share one 8 s deadline, inside the 15 s lease; a fetch given an already-expired signal fails at once. If the compare-and-set loses after a successful refresh, the tokens just issued are revoked (queued when the server can't be reached). A refresh token the grant already holds is never revoked by that path.
- **Only real refusals delete a grant.** `invalid_grant`, a changed server (`server_drift`) and a client record that is truly missing end the grant. A metadata mismatch, a network error or a refused scope releases the lease and returns a retryable `refresh_unavailable`.
- **Shared client that stopped working.** `invalid_client` has its own code. The person's grant is kept; the shared record is marked dead (compare-and-set on the value that was used) and that person is asked to sign in again, because their refresh token belongs to the dead registration. The next sign-in re-registers and replaces the dead, expired or unreadable record by compare-and-set instead of reading the stale row. A grant remembers the `client_id` it was issued to; if the record has since been replaced, refresh asks for sign-in without calling the server.
- **Grants are never upserted.** The callback marks the pending sign-in `succeeded` first and stops if that fails (for example because the account was deleted). `insertGrant` stores only when no grant exists and that sign-in is still `succeeded`; otherwise the callback takes the existing grant's lease, replaces it with `casReplaceGrant`, and revokes the old tokens. `deleteAllForPrincipal` purges pending sign-ins before it lists grants, so a callback that finishes later has nothing to write to. Tokens that were issued but not kept (wider scope than requested, failed store) are revoked.
- **No browser session.** When the person presses Continue on the start page, the pending record notes (inside its sealed payload) that it was confirmed without a session. At the callback a browser with no session is accepted only for such a record, with the matching nonce cookie; a different signed-in person is always refused. Opening the start page stores nothing: every visit gets its own nonce in its cookie and form, so a link-preview bot fetching the page binds nothing. The Continue POST (cookie equals form nonce, same origin) moves the sign-in from `created` to `started` atomically and stores that nonce; the first Continue wins and a second finds it no longer `created`. The form body is read with a 2 KB cap, and the nonce cookie is cleared once the callback has run.
- **Sealing and addresses.** Salt, IV and tag must be exactly 16, 12 and 16 bytes and GCM runs with a fixed 16-byte tag. IPv6 is an allow-list: only `2000::/3` is public, minus `2001::/23`, `2001:db8::/32`, `2002::/16`, `3fff::/20` and `fd00:ec2::254`; mapped IPv4 is judged by its address. `192.88.99.0/24` is refused too.
- **Catalog ids** follow eve's connection-name rule: lowercase letters, digits and dashes, starting with a letter.

## 12. Operating notes (0.2)

- **Failure handling.** A refresh failure that is not a refusal keeps the grant and is not retried by every caller: concurrent callers in a process share one attempt, and the grant waits out a backoff (2 s doubling to 5 min, or `Retry-After`). The write that stores a refreshed token is retried inside the lease, and if the store stays down the caller still gets the new token. A refresh that finds its grant replaced revokes what it just got.
- **Revocation.** The row is queued before the grant is deleted or replaced, then one short attempt (3 s, both tokens at once) removes it. `maintain()` claims due rows (`claimed_until`, migration 003) so concurrent workers don't repeat them. A 400 for the access token counts as "this server doesn't revoke those".
- **Providers.** Discovery is cached per app for 60 s, and each issuer has a breaker (3 unreachable answers in a row open it for 30 s, then one trial call). Answers that don't match the catalog's pins don't count: they prove the server is up.
- **Leases** are judged by the database's clock, so servers with drifting clocks can't both hold one.
- **Events and health** exist so an operator can tell a TLS failure from a 503 and can check that an old key is safe to drop. Neither carries a secret.

## 13. API apps, the SDK, personal clients and the gateway (0.5)

**Catalog.** `CatalogApp = McpApp | ApiApp`. An API app has `kind: "api"`, a pinned `baseUrl` and `extraOrigins`, `auth` (OAuth 2 with endpoints pinned in the entry, or an API key), and tools. `validateApiApp` checks at load: https origins (loopback http only with `allowInsecureLocalhost`), scopes present, tool names and `<app>__<tool>` length, every input schema compiles to JSON schema, the app's risk equals its worst tool's, tool scopes are a subset of the app's. `scripts/catalog-check.ts` does the same statically and never calls a provider.

**Sign-in.** `src/oauth/api.ts` implements the authorization-code flow against the pinned endpoints, with no discovery. `pinnedServer(app)` builds the same validated-server record MCP grants use, so drift checks and sealing are unchanged: the AAD pin is `[baseUrl, tokenEndpoint]`. Refresh uses the lease and compare-and-set path; revocation is queued before delete and needs no client secret (Slack uses `auth.revoke`; Microsoft has none). Slack uses `user_scope` and no PKCE because its PKCE is opt-in and drops the secret.

**Call pipeline** (`Sdk.call`): validate input with zod; require a grant (else sign-in or setup); check the tool's scopes against the grant; policy decision; approval gate; per-person rate limit; build the request; `resolveRequest`; get the token (refreshing); `apiFetch`; read the answer; on 401 invalidate and retry once; 429 is a retryable error; provider errors become a code; optional `next` second request (look-then-write, same policy); `shape`; `finalize` (60,000-character cap, tokens redacted); audit `tool_call` (app, tool, risk, outcome; no arguments, no result).

**Threat notes, API apps.** A builder is code in the catalog, reviewed like the entry, but it takes model-chosen input, so it returns a path that `resolveRequest` confines: one leading slash, no `//`, `://`, backslash, control character, whitespace or query in the path, and an origin equal to the base or a listed extra. Only `range` and `prefer` headers pass. Responses are read to 6 MiB and cut to 60,000 characters; redirects are not followed; provider error text never reaches the agent. Prompt injection in mail, files or messages is not solved: it is why `message` always asks and why calendar events never email guests (their risk stays `act` only because of that) and Outlook events carry no attendees. Sheets values are written raw so a formula in model text isn't evaluated.

**Approvals.** `connector_approvals`: the call (tool, canonical JSON input, one-line summary) is sealed (kind `approval`), bound to person, app and tool. Status pending, approved, used, once; 15 minutes. The person approves through `connector.approve(person, id)` or the `/approve/<id>` page, which requires the host session (`resolvePrincipal`), the same-origin check and a cookie nonce equal to the form's. An approval id is the model's to quote, not to grant. A host hook can only tighten; money and message always ask.

**Personal clients.** `connector_personal_clients`: sealed (kind `personal_client`, AAD issuer, id, provider). Resolution: the person's client (if the host allows it), else the host's, else `needs_setup`. A grant stores a client key `person|host:<provider>:<fingerprint>` (first 16 hex of sha256 of the client id). Refresh and revoke look the client up by that key: if it was replaced the grant is kept but unusable until sign-in (`client_replaced`); saving a different client, or deleting it, disconnects the person's grants made with the old one (revocations queued first). The secret is never echoed, logged, audited or put in an event. Inputs are shape-checked. Rate-limited per person.

**Gateway.** `createGateway(connector, { resolvePrincipal })` returns a fetch handler: per request a low-level MCP `Server` and a stateless Streamable HTTP transport with JSON responses. `tools/list` is `connector.tools(person)`; `tools/call` is `connector.call` with an optional `approval_id` argument added to tools that can need approval. Threat notes: the gateway authenticates nothing itself, so the host's `resolvePrincipal` is the boundary; a request carrying an `Origin` not in `allowedOrigins` gets 403 (DNS rebinding); no state outlives a request; the approval link is for the person, and the agent cannot act on it.

**Not done.** Proxying MCP apps through the SDK and gateway. The eve adapter exposes MCP apps only.

## 14. Cards, previews and MCP Apps (0.6)

**What a card is.** `CardSpec` (`src/cards/spec.ts`): a `Card` holding up to sixty children from a fixed set of ten more components (Section, Stat, Table, List, Item, Message, Event, File, Callout, Link), two hundred nodes at most. A tool's `card(result, input)` draws the shaped, capped, token-free result; `preview(input)` draws a write from its input. The helpers in `src/cards/kit.ts` write dates, sizes and kinds from the values alone (no clock, zone or locale), so the same data gives the same card. `cleanCard` is the one gate: it rebuilds the tree from the allowed components in the allowed places, makes every string plain (`plain` removes control, zero-width and direction-changing characters), cuts it to size and keeps only https links without credentials. `toText`, `toCardHtml` and `toOpenUILang` all clean first.

**Threat notes.**

- *Injection into OpenUI Lang.* Card text comes from mail, files and messages, so it is hostile. The serializer never pastes text: every value is `JSON.stringify`'d (the language reads double-quoted strings as JSON), and `<`, `>`, `]`, the backtick, U+007F to U+009F and U+2028/2029 are written as `\uXXXX` too, because the language looks for `]]>openui:` markers, code fences and comments before it reads strings. Statements are `root` and `n<k>`, one per line, children by reference. A test feeds quotes, backslashes, newlines, `)`, `=`, markers, fences, `#`, `//`, `$state`, `@Run`, separators and surrogates through the real parser and gets the cleaned card back with no extra statement. The connector's own card app does not use OpenUI Lang at all (see below), so this matters for hosts that render it themselves.
- *Previews must not hide part of the bound input.* A value cut at the end of a long line is the classic way to slip an extra guest or recipient past a reader, so lists (guests, labels, rows) are drawn one per row, and `cleanCardReport` notes whenever cleaning had to cut text, rows, columns, items or nodes. A cut preview opens with a warning, `getApproval` reports `complete: false`, and the page shows the exact request open. The exact request is printed up to 200,000 characters; anything longer gets `reviewable: false` and the page refuses to approve it (the POST checks too).
- *Previews must match the bound input.* `openRequest` seals `canonicalJson(input)` and draws `request.preview` from that same text parsed back; `consume` and `getApproval` draw it from the sealed text after opening it. The model's own words (its summary of what it is doing) never enter a preview. A preview that throws, or comes back empty, is replaced by every field of the input by name; one with hidden characters gets a warning. A test runs every write tool of the catalog and checks that each value of the input appears in its preview; another checks that the page's preview equals `request.preview` and that other input is refused with the same approval.
- *The approval page.* The preview is `toCardHtml`: escaped text in a fixed set of elements, no scripts, no images, no inline handlers, links `rel="noopener noreferrer"`. The page keeps its policy (`default-src 'none'`, `frame-ancestors 'none'`), the session check and the form nonce. The exact input stays under the card as JSON.
- *The iframe.* The ui:// resource is one HTML document with its script and stylesheet inlined, under a meta policy of `default-src 'none'` with those two allowed by hash, and `connect-src`, `img-src`, `frame-src`, `form-action` and `base-uri` all `'none'`; its `_meta.ui.csp` asks the host for no domains. The app is the connector's own code (about 10 KiB): the card arrives as JSON in the result's `_meta`, is cleaned by the same `cleanCard` the server uses, and is built with `createElement` and `textContent` from the same layout (`viewOf`) the approval page uses. An earlier build bundled React and an OpenUI Lang renderer (520 KiB, with the parser's optional telemetry cut out); drawing eleven fixed components needs neither, and dropping them leaves nothing third-party to audit in the frame. `scripts/build-card-app.ts` fails if the bundle pulls in any other file, or contains a network call, navigation (`window.open`, `location` or `href` assignment), markup from a string, `eval`/`Function`, an element that loads something, storage, a tool call, chat message or context update, a Node global, `</script` or any address. CI checks the committed bundle is what the sources build to. The app speaks only to `window.parent`, ignores messages from anything else, and answers any request it does not know with "method not found".
- *Tokens and the model.* The card is not in `content` or `structuredContent`: hosts give a result's `_meta` to the app, not the model, so the model reads each answer once and never sees card markup it might copy.
- *Hosts that inject scripts.* The meta policy allows only the app's own script. A host that adds its own inline script to the document after the policy (rather than speaking over postMessage) would have it blocked; one that adds it before the `<meta>` is unaffected. Checked in a browser for both cases.
- *No approval from cards.* Tools that have a card are `visibility: ["model"]`, so a host does not let the app call them, and the app has no code that calls a tool, sends a message or updates the model's context. Links have no `href`: a click asks the host to open the https address (`ui/open-link`), and the host decides. An approval card's link opens the approval page, where approving still needs the person's own session and a nonce: nothing in an iframe can approve.

**Size.** The resource is about 16 KB. `npm run cards:build -- --check` (in CI) fails when the committed bundle is not what the sources build to.

**Shared vocabulary.** Component names, argument order, the four tones and the limits (`CARD_LIMITS`) are kept small and documented in `cardLibrarySpec` so they can be shared with other surfaces later.

**Not done.** Approvals that depend on state the input does not carry (a saved draft's text, a reply's recipients, a channel's or file's name) say so rather than show it. Resolving those at approval time, sealing what was shown with a hash and refusing at run time if it changed, is the next step.
