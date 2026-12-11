# Changelog

## 0.6.0

### Added

- **Cards.** `CardSpec`: a fixed set of eleven components (`Card`, `Section`, `Stat`, `Table`, `List`, `Item`, `Message`, `Event`, `File`, `Callout`, `Link`), drawn by the connector from typed data with no model involved. Builders (`card`, `section`, `stat`, ...), `cleanCard`, and `toText`, `toCardHtml` (with `CARD_CSS`) and `toOpenUILang`.
- Every tool of the six API apps draws a card: reads draw their answer, writes draw a preview for their approval and a "Done" card. `ApiTool` gains optional `card(result, input)` and `preview(input)`.
- `call()` returns `card` with an `ok` answer when the tool has one, and `request.preview` with `needs_approval`. `tools()` adds `hasCard`. `getApproval()` adds `preview`. `cardForResult(result)` gives a card for any status.
- The approval page shows the preview card, with the exact request as JSON under it, open when the card had to cut anything. `getApproval()` adds `complete` and `reviewable`; a request too long to show in full (over 200,000 characters) cannot be approved on the page.
- **MCP Apps.** The gateway serves one UI resource, `ui://sochen-connector/card` (`text/html;profile=mcp-app`, about 16 KB, no dependencies inside), names it in `_meta.ui.resourceUri` of every tool with a card, and puts the card in each result's `_meta["sochen-connector/card"]`, which the model does not read. The resource is self-contained, asks for no domains, and cannot call tools or approve.
- `cardLibrarySpec` (the components as an OpenUI library spec) and `cardPrompt` (the grammar in under 250 tokens) for hosts that use OpenUI Lang.
- `npm run cards:build` rebuilds the card app; `-- --check` verifies the committed one, and CI runs it.

### Changed

- The gateway declares the `resources` capability, and its default version is 0.6.0.
- The approval page prints up to 200,000 characters of the exact request (was 3,000), and its policy adds `form-action 'self'`. Every page's policy adds `base-uri 'none'`.
- Card links need a host name with a dot.

## 0.5.0

### Added

- **API apps.** Catalog entries with `kind: "api"`: a pinned base URL, OAuth 2 (PKCE, endpoints pinned in the entry) or an API key pasted on the connector's own page, and typed tools (zod input, request builder, optional response shaper). Refresh, revocation, leases, audit, the approval floor and rate limits are shared with MCP apps.
- Six apps: `gmail`, `google-calendar`, `google-drive`, `google-sheets`, `outlook`, `slack`. Deletes, sharing, forwarding, mail rules and account settings are not offered.
- **Plain SDK:** `connector.tools()`, `available()`, `call()`, `approve()`; statuses `ok`, `needs_approval`, `needs_sign_in`, `needs_setup`, `denied`, `error`. Formatters `toOpenAITools`, `toAnthropicTools`, `toAiSdkTools`, and `createToolRunner`.
- **Gateway:** `createGateway(connector, { resolvePrincipal })`, one MCP Streamable HTTP endpoint with `<app>__<tool>` tools. Approval happens on the connector's `/approve/<id>` page, tied to the person's session.
- **Approvals:** sealed, bound to person, app, tool and exact input, single use, 15 minutes.
- **Bring your own client:** a person can save their own OAuth client per provider (sealed, never logged). Order: theirs, else the host's `clients`, else `needs_setup`. Grants remember their client; changing or deleting it revokes them. `allowPersonalClients` turns it off or limits it.
- Pages: `/connect`, `/client`, `/approve/<id>`, and an API-key page under `/start`.
- `npm run catalog:check` validates API apps statically.
- Config: `clients`, `allowPersonalClients`, `clientPath`, `approvePath`, `connectPath`; limits `apiCallsPerPrincipalPerMinute`, `approvalsPerPrincipalPerHour`, `clientChangesPerPrincipalPerHour`. `Connector.mcpApp(id)`.

### Migrations

- `004_approvals_and_personal_clients.sql` adds two tables. Run `store.migrate()` as before.

### Changed

- `CatalogApp` is now `McpApp | ApiApp`. Code that reads `app.url` or `app.issuer` must narrow on `app.kind` (MCP entries have `kind: "mcp"`).
- Slack apps use a client secret rather than PKCE.

### Not yet

- MCP apps through the SDK and gateway (`call()` answers `unsupported`; use eve).

## 0.4.0

### Added

- The catalog now offers 45 more apps, 50 in all: Linear, Canva, Dropbox, monday.com, ClickUp, Webflow, Wix, PayPal, Stripe, Razorpay, Cloudflare Observability, Sentry, Vercel, Zapier, Intercom, Calendly, Cal.com, Granola, Netlify, Supabase, Neon, Hugging Face, Zerodha Kite, Atlassian, Gamma, Miro, Fireflies, Fathom, Ramp, Readwise, Raindrop.io, Fastmail, GitLab, Attio, Mixpanel, Amplitude, PostHog, PagerDuty, CircleCI, Prisma Postgres, Context7, DeepL, Cashfree, Mercury and Lucid.
- Risk levels: `money` for PayPal, Stripe, Razorpay, Zerodha Kite (GTT orders), Ramp, Cashfree and Mercury; `message` for Zapier, Intercom and Fastmail; `read` for Cloudflare Observability, Mixpanel and Context7; `act` for the rest. Tools without a catalog entry still count as at least `act`.
- Every new entry pins the issuer, resource and endpoint origins that `npm run catalog:check` found.

## 0.3.0

### Added

- Outgoing requests offer hybrid post-quantum TLS key exchange first: groups `X25519MLKEM768:X25519:prime256v1:secp384r1`. Servers that only speak classical TLS still connect. The runtime is checked once; without the hybrid group the classical list is used.
- `SafeFetchOptions.tlsGroups` (override) and `requirePostQuantumTls` on `createSafeFetch` and `createConnector` (default false): when true and the runtime lacks the group, construction fails with `post_quantum_tls_unavailable`. The negotiated group per server is not visible in Node, so there is no per-server enforcement.
- `health().postQuantumTls`: whether this runtime can offer the hybrid group.
- `postQuantumTlsSupported()` export.
- `npm run catalog:check` records `postQuantumTls` per app (a handshake offering only `X25519MLKEM768` to the MCP host and the token-endpoint host).

### Changed

- Sealed format v2: the record key is derived with a 32-byte salt into 64 bytes, 32 for AES-256-GCM and 32 as a key commitment stored in the blob and checked in constant time before decrypting. New seals are v2; v1 blobs still open.
- `isStale` is true for any v1 blob, so `reseal()` migrates them; `health().underOtherKey` and `reseal().remaining` count v1 records too. Queued revocations and open sign-ins are not rewritten and drain on their own. Once everything is v2 you cannot go back to 0.2.0 without losing the ability to read those records.
- SECURITY.md has a Cryptography section.

## 0.2.0

### Added

- `onEvent` option: typed events for refresh failures (with the class of cause), revocation outcomes, circuit-breaker changes and store errors. No tokens, codes, secrets or person ids.
- `connector.health()`: store reachability, key-ring status, revocation queue depth and age, records still under a non-current key, open breakers.
- `connector.maintain({ budgetMs })`: revocation retries and purges in one call, safe to run from several instances or overlapping cron runs.
- `connector.resetClient(appId)`: makes the next sign-in register this host again.
- A 60 second discovery cache and a per-issuer circuit breaker (`discovery` option).
- `PostgresStore` option `clock` (`"database"` by default, `"caller"` for tests that fake time).
- Migration `003_revocation_claims.sql` (adds `connector_revocations.claimed_until`). Run `store.migrate()` as usual.
- One store test suite (`test/store.contract.test.ts`) that runs the same cases against `MemoryStore` and `PostgresStore`.

### Changed

- Money and message tool calls are denied when the decision cannot be written to the audit log.
- A failed refresh is not repeated by every caller: callers in one process share a single attempt, and that grant is left alone for 2 seconds, doubling to 5 minutes (or the server's `Retry-After`).
- The write that saves a refreshed token is retried; if the store stays down the caller still receives the new token.
- A revocation is queued before its grant is deleted. `disconnect()` now throws and leaves the grant in place if the queue cannot be written. Tokens are then revoked straight away with a 3 second budget (both at once), and the queue row is removed on success. Queued rows are retried up to 10 times over about a day. A server that answers 400 for the access token (it doesn't revoke those) no longer counts as a failure once the refresh token is revoked.
- `deleteAllForPrincipal()` carries on past an app that fails and throws `delete_incomplete` at the end (and then does not audit `account_deleted`); run it again to finish.
- The browser callback always sends the browser back to eve, even when the store fails after tokens were issued; the tokens are revoked.
- A code exchange answered `invalid_client` marks the shared registration dead, so the next sign-in registers again.
- `expires_in` is taken as a whole number of seconds, at most ten years. A token is renewed early by a fifth of its lifetime, at most 60 seconds (was a flat 60).
- `/start` answers 503 (with the page's security headers) on a store error instead of rejecting; only a bad link is a 400.
- `isActive`, `onConnected`, `resolvePrincipal` and `describePrincipal` are time-boxed (2 to 5 seconds), as is each audit write (3 seconds). The refresh's registration lookup is covered by the refresh deadline.
- Lease expiry is judged by the database's clock on Postgres.
- Outgoing requests: a name lookup is bounded by the caller's deadline; each address gets 3 seconds to connect (`connectTimeoutMs`) before the next is tried.
- Purges delete in batches of 1000. Expired sign-ins are kept for 2 minutes after they expire, so a callback that arrived just in time can finish.
- `reseal()` also returns `remaining`, the number of sealed records still under another key.
- `MemoryStore` refuses fractional or out-of-range times and a repeated state hash, as Postgres does.

### Fixed

- `reseal()` on Postgres stopped after the first page of grants when people shared an issuer, which made retiring the old key destroy the rest.

### For authors of custom stores

The `Store` interface gained `claimRevocations(now, limit, claimMs)` and `stats(keyId)`; `purgeExpiredPending`, `purgeAudit` and `purgeCounters` take an optional batch `limit`; `GrantPatch` takes an optional `updatedAt`. `adminListGrants` must return every grant exactly once across pages. `Sealer` gained `currentKeyId`.

## 0.1.0

First release.
