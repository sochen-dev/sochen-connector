import { lookup } from "node:dns/promises";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import { createSecureContext } from "node:tls";
import { ConnectorError } from "../types.js";
import { isBlockedAddress, isLoopback } from "./address.js";

export interface SafeFetchOptions {
  /**
   * Follow redirects for GET and HEAD, at most `maxRedirects`, re-checking every hop.
   * Anything that carries a body or credentials never follows one: a redirect is an error.
   */
  readonly followRedirects?: boolean;
  readonly maxRedirects?: number;
  /** Tests only: allow plain http, and loopback addresses, to a local mock server. Refused when NODE_ENV is "production". */
  readonly allowInsecureLocalhost?: boolean;
  readonly timeoutMs?: number;
  /** How long one address gets to complete its connection (TLS included) before the next address is tried. Default 3000. */
  readonly connectTimeoutMs?: number;
  readonly maxBytes?: number;
  /**
   * TLS key-exchange groups, colon separated, most preferred first. Default: the hybrid post-quantum group
   * first with classical groups behind it (`X25519MLKEM768:X25519:prime256v1:secp384r1`), or only the
   * classical ones when this runtime doesn't have the hybrid group. A server that doesn't speak the hybrid
   * group still connects with a classical one.
   */
  readonly tlsGroups?: string;
  /** Fail with `post_quantum_tls_unavailable` when this runtime can't offer the hybrid group, instead of falling back. Default false. */
  readonly requirePostQuantumTls?: boolean;
  /** Test seam: how a host name is resolved. */
  readonly resolve?: (host: string) => Promise<readonly string[]>;
}

export const HYBRID_GROUP = "X25519MLKEM768";
const CLASSICAL_GROUPS = "X25519:prime256v1:secp384r1";
let hybridSupported: boolean | undefined;

/** Whether this runtime's TLS library accepts the hybrid post-quantum group. Checked once. Says nothing about any server. */
export function postQuantumTlsSupported(): boolean {
  if (hybridSupported === undefined) {
    try {
      createSecureContext({ ecdhCurve: HYBRID_GROUP });
      hybridSupported = true;
    } catch {
      hybridSupported = false;
    }
  }
  return hybridSupported;
}

/** The groups to offer, and whether a hybrid group is among them. */
function resolveGroups(options: SafeFetchOptions): string {
  if (options.tlsGroups !== undefined) {
    if (!/^[A-Za-z0-9_:-]{1,200}$/.test(options.tlsGroups)) throw new ConnectorError("config_invalid", "tlsGroups is a colon separated list of group names.");
    if (options.requirePostQuantumTls && !options.tlsGroups.split(":").includes(HYBRID_GROUP)) throw new ConnectorError("config_invalid", "requirePostQuantumTls needs X25519MLKEM768 in tlsGroups.");
    return options.tlsGroups;
  }
  return postQuantumTlsSupported() ? `${HYBRID_GROUP}:${CLASSICAL_GROUPS}` : CLASSICAL_GROUPS;
}

const REFUSED = "That address is not allowed.";
const DEFAULT_RESOLVE = async (host: string) => (await lookup(host, { all: true, verbatim: true })).map((a) => a.address);

function refuse(code = "address_blocked"): never {
  throw new ConnectorError(code, REFUSED);
}

/** Rejects when `p` outlasts `ms` or `signal` aborts, whichever is first. The lookup itself can't be cancelled, but nobody waits on it. */
function within<T>(p: Promise<T>, ms: number, signal?: AbortSignal | null): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new ConnectorError("timeout", "The server took too long.", true)), ms);
    const onAbort = () => reject(new ConnectorError("aborted", "Cancelled.", true));
    if (signal?.aborted) onAbort();
    signal?.addEventListener("abort", onAbort, { once: true });
    p.then(resolve, reject).finally(() => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    });
  });
}

/**
 * Throws unless `raw` is an https URL (no userinfo) whose every resolved address is public. Returns the
 * addresses to connect to. The name lookup is bounded by `signal` and `timeoutMs`, not by the resolver.
 */
export async function checkUrl(raw: string | URL, options: SafeFetchOptions = {}, signal?: AbortSignal | null): Promise<{ url: URL; addresses: string[] }> {
  const local = options.allowInsecureLocalhost === true;
  if (local && process.env.NODE_ENV === "production") throw new ConnectorError("config_invalid", "allowInsecureLocalhost cannot be used in production.");
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return refuse("url_invalid");
  }
  if (url.username || url.password) return refuse("url_invalid");
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (url.protocol !== "https:" && !(local && url.protocol === "http:")) return refuse("url_not_https");
  const addresses = isIP(host) ? [host] : [...(await within((options.resolve ?? DEFAULT_RESOLVE)(host).catch(() => []), options.timeoutMs ?? 10_000, signal))];
  if (addresses.length === 0) return refuse("dns_failed");
  // Every address must be public (or, in tests, loopback): one bad record poisons the name.
  for (const a of addresses) {
    if (isBlockedAddress(a) && !(local && isLoopback(a))) return refuse();
  }
  return { url, addresses };
}

interface Hop {
  readonly status: number;
  readonly headers: Headers;
  readonly body: Buffer;
}

function once(url: URL, address: string, init: { method: string; headers: Headers; body?: Buffer }, o: Required<Pick<SafeFetchOptions, "timeoutMs" | "connectTimeoutMs" | "maxBytes" | "tlsGroups">>, signal?: AbortSignal | null): Promise<Hop> {
  return new Promise((resolve, reject) => {
    const secure = url.protocol === "https:";
    const headers: Record<string, string> = {};
    init.headers.forEach((v, k) => (headers[k] = v));
    headers.host = url.host;
    if (init.body) headers["content-length"] = String(init.body.length);
    // We connect to the address we checked, not to the name again: nothing can rebind it between check and use.
    // `agent: false` keeps proxy environment variables out of it.
    const req = (secure ? httpsRequest : httpRequest)({
      host: address,
      port: url.port || (secure ? 443 : 80),
      method: init.method,
      path: `${url.pathname}${url.search}`,
      headers,
      agent: false,
      ...(secure ? { servername: isIP(url.hostname) ? undefined : url.hostname, ecdhCurve: o.tlsGroups } : {}),
    });
    const fail = (e: Error) => {
      req.destroy();
      reject(e instanceof ConnectorError ? e : new ConnectorError("network_error", "The server could not be reached.", true));
    };
    const timer = setTimeout(() => fail(new ConnectorError("timeout", "The server took too long.", true)), o.timeoutMs);
    const onAbort = () => fail(new ConnectorError("aborted", "Cancelled.", true));
    signal?.addEventListener("abort", onAbort, { once: true });
    // An address that never completes its connection (a silently dropped route) must not use up the whole time-out.
    const connecting = setTimeout(() => fail(new ConnectorError("connect_timeout", "The server could not be reached.", true)), o.connectTimeoutMs);
    req.on("socket", (socket) => socket.once(secure ? "secureConnect" : "connect", () => clearTimeout(connecting)));
    const done = () => {
      clearTimeout(connecting);
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };
    if (signal?.aborted) {
      done();
      onAbort();
    }
    req.on("error", (e) => {
      done();
      fail(e);
    });
    req.on("response", (res) => {
      const chunks: Buffer[] = [];
      let size = 0;
      res.on("data", (c: Buffer) => {
        size += c.length;
        if (size > o.maxBytes) {
          done();
          fail(new ConnectorError("response_too_large", "The response was too large."));
        } else chunks.push(c);
      });
      res.on("error", (e) => {
        done();
        fail(e);
      });
      res.on("end", () => {
        done();
        const h = new Headers();
        for (let i = 0; i < res.rawHeaders.length; i += 2) {
          try {
            h.append(res.rawHeaders[i]!, res.rawHeaders[i + 1]!);
          } catch {
            /* skip an unparsable header */
          }
        }
        resolve({ status: res.statusCode ?? 0, headers: h, body: Buffer.concat(chunks) });
      });
    });
    req.end(init.body);
  });
}

async function bodyOf(init: RequestInit | undefined, headers: Headers): Promise<Buffer | undefined> {
  const b = init?.body;
  if (b === undefined || b === null) return undefined;
  if (typeof b === "string") return Buffer.from(b);
  if (b instanceof URLSearchParams) {
    if (!headers.has("content-type")) headers.set("content-type", "application/x-www-form-urlencoded");
    return Buffer.from(b.toString());
  }
  if (b instanceof ArrayBuffer) return Buffer.from(b);
  if (ArrayBuffer.isView(b)) return Buffer.from(b.buffer, b.byteOffset, b.byteLength);
  throw new ConnectorError("body_unsupported", "Unsupported request body.");
}

/**
 * A fetch that only reaches public addresses: https only, every resolved address checked, the
 * connection pinned to a checked address, redirects checked per hop (or refused), with a time-out
 * and a response-size cap. Use one with `followRedirects` for discovery, and one without for every
 * request that carries credentials, codes or bodies.
 */
export function createSafeFetch(options: SafeFetchOptions = {}): typeof fetch {
  if (options.requirePostQuantumTls && !postQuantumTlsSupported()) {
    throw new ConnectorError("post_quantum_tls_unavailable", "This runtime cannot offer hybrid post-quantum TLS (X25519MLKEM768), and requirePostQuantumTls is set.");
  }
  const tlsGroups = resolveGroups(options);
  const timeoutMs = options.timeoutMs ?? 10_000;
  const connectTimeoutMs = options.connectTimeoutMs ?? 3_000;
  const maxBytes = options.maxBytes ?? 1_048_576;
  const maxRedirects = options.maxRedirects ?? 5;
  return (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    if (typeof input !== "string" && !(input instanceof URL)) throw new ConnectorError("request_unsupported", "Unsupported request.");
    const method = (init?.method ?? "GET").toUpperCase();
    const headers = new Headers(init?.headers);
    const body = await bodyOf(init, headers);
    const mayFollow = options.followRedirects === true && (method === "GET" || method === "HEAD") && !body;
    let target: string | URL = input;
    for (let hop = 0; ; hop += 1) {
      const { url, addresses } = await checkUrl(target, options, init?.signal);
      let result: Hop | undefined;
      let lastError: unknown;
      for (const address of addresses.slice(0, 3)) {
        try {
          result = await once(url, address, { method, headers, body }, { timeoutMs, connectTimeoutMs, maxBytes, tlsGroups }, init?.signal);
          break;
        } catch (e) {
          lastError = e;
          // A refused or timed-out connection moves on to the next address; anything else is final.
          if (e instanceof ConnectorError && e.code !== "network_error" && e.code !== "connect_timeout") throw e;
        }
      }
      if (!result) throw lastError;
      if ([301, 302, 303, 307, 308].includes(result.status)) {
        if (!mayFollow) throw new ConnectorError("redirect_refused", "The server tried to redirect, which is not allowed here.");
        if (hop >= maxRedirects) throw new ConnectorError("too_many_redirects", "Too many redirects.");
        const location = result.headers.get("location");
        if (!location) throw new ConnectorError("redirect_refused", "Bad redirect.");
        const next = new URL(location, url);
        if (next.origin !== url.origin) {
          headers.delete("authorization");
          headers.delete("cookie");
        }
        target = next;
        continue;
      }
      const empty = [101, 204, 205, 304].includes(result.status);
      return new Response(empty ? null : new Uint8Array(result.body), { status: result.status, headers: result.headers });
    }
  }) as typeof fetch;
}

export { isBlockedAddress } from "./address.js";
