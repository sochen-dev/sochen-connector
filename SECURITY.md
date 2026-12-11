# Security policy

## Reporting a vulnerability

Please report privately, not in a public issue: use GitHub's "Report a vulnerability" (private security advisory) on this repository. Include what you found, how to reproduce it, and what it lets someone do. We aim to reply within 3 working days and to ship a fix for confirmed issues as quickly as we can, crediting you if you like.

Please don't test against other people's accounts or against the real servers in the catalog beyond what a normal sign-in does.

## What is in scope

- Token handling: sealing, storage, refresh, revoke and delete, and anything that could leak a token, code, verifier or secret (logs, errors, audit rows, URLs).
- The sign-in flow: the `/start` and callback handlers, principal binding, state, nonce cookie, PKCE, mix-up and open-redirect defenses, callback URL checks.
- Isolation between people (any way to read, use or overwrite another principal's grant, pending sign-in or audit rows).
- Outbound request safety (SSRF, DNS rebinding, redirect handling).
- The approval policy: any way to make `money` or `message` calls run without asking, or to loosen a decision through a hook, annotation or option.
- The catalog loader and its pins.
- API apps: origin pinning, request building, response caps, API-key handling, and anything that lets a tool reach a host the entry does not list.
- Approvals: any way to run a `message` or `money` call without the person's own approval, to reuse an approval for other input, or for the agent to approve itself.
- Personal OAuth clients: reading, using or overwriting another person's client, or the secret appearing anywhere but the sealed record.
- The gateway's handling of origins and principals (authentication itself is the host's `resolvePrincipal`).
- The eve adapter's handling of eve's authorization and approval contracts.
- Cards and previews: a preview that differs from the input an approval is bound to, text that escapes its string in OpenUI Lang or its element in the approval page's HTML, and anything in the card app that can load or send something, call a tool or approve.

## What is not

- Bugs in eve, MCP servers or authorization servers themselves (report those to their owners), except where this library should have defended against them.
- A gateway or approval page exposed with a weak `resolvePrincipal`: it is the only authentication they have.
- Provider-side limits: Gmail and Drive scopes are restricted by Google and need Google's verification and security assessment for public use.
- A host that passes a wrong `resolvePrincipal` or a weak key, or that disables the checks it was told not to disable (`allowInsecureLocalhost` is for tests and refuses to run in production).
- Prompt injection in what tools return: the approval policy limits what an agent can do, but it can't judge content.
- Denial of service by someone who already has the host's credentials.
- Findings that need a malicious dependency or a compromised build.

## Cryptography

- **What is sealed.** Tokens, client registrations, pending sign-ins and queued revocations are sealed before they reach the store. Each record uses AES-256-GCM with a key derived by HKDF-SHA-256 from a ring key and a fresh 32-byte salt. The record's context (kind, person, app, URL, issuer, key id) is bound in as length-prefixed associated data, so a blob does not open anywhere else.
- **Key commitment (format v2, 0.3.0).** AES-GCM alone does not commit to its key: one ciphertext can be built to open under two different keys. HKDF here yields 64 bytes; 32 are the AES key and 32 are a commitment stored in the blob, which is compared in constant time before anything is decrypted. `seal` writes v2. v1 blobs from 0.2.0 still open and are counted as not current by `health()`; `reseal()` (or `maintain` upkeep you already run) rewrites grants and client registrations as v2. Queued revocations and open sign-ins are not rewritten; they drain on their own.
- **Why storage has no post-quantum change.** Sealing is symmetric with a key the host holds; there is no public-key exchange to replace. A quantum computer running Grover's algorithm roughly halves the effective key length, which leaves about 128 bits for a 256-bit key. The weak points are the key ring itself (keep it in a secret manager and rotate it) and the database.
- **TLS to apps (0.3.0).** Outgoing requests offer the hybrid group `X25519MLKEM768` first, then `X25519`, `prime256v1` and `secp384r1`, so traffic recorded today is not decryptable later by breaking the key exchange alone, when the server supports the hybrid group. If the server does not, the connection uses a classical group as before. This is a property of the runtime (Node 22 with OpenSSL 3.5 or newer) and of each app's server. Node does not report which group was negotiated, so the library cannot tell you per server, and `requirePostQuantumTls` only checks that this runtime can offer the group. `health().postQuantumTls` reports that runtime status. `npm run catalog:check` records whether each catalog server completes a handshake offering only the hybrid group; a TLS-intercepting proxy on the path makes that probe measure the proxy.
- **0.5.0 additions.** Approvals (kind `approval`) and personal OAuth clients (kind `personal_client`) are sealed with the same key ring, bound to person and, for clients, provider. API-key grants hold the key sealed. Outbound requests of API apps use the same public-https fetch.
- **Not covered.** The connection from your host to Postgres is the host's to secure: use `sslmode=verify-full`, and note that this library does not configure it. Signatures and certificates in TLS are still classical.

## Supported versions

Only the latest 0.x release gets fixes.
