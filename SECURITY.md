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
- The eve adapter's handling of eve's authorization and approval contracts.

## What is not

- Bugs in eve, MCP servers or authorization servers themselves (report those to their owners), except where this library should have defended against them.
- A host that passes a wrong `resolvePrincipal` or a weak key, or that disables the checks it was told not to disable (`allowInsecureLocalhost` is for tests and refuses to run in production).
- Prompt injection in what tools return: the approval policy limits what an agent can do, but it can't judge content.
- Denial of service by someone who already has the host's credentials.
- Findings that need a malicious dependency or a compromised build.

## Supported versions

Only the latest 0.x release gets fixes.
