import { afterEach, describe, expect, it, vi } from "vitest";

afterEach(() => {
  vi.doUnmock("node:tls");
  vi.resetModules();
});

describe("post-quantum TLS", () => {
  it("is available on this runtime and is only required when asked for", async () => {
    const { createSafeFetch, postQuantumTlsSupported } = await import("../src/net/safe-fetch.js");
    expect(postQuantumTlsSupported()).toBe(true);
    expect(() => createSafeFetch({ requirePostQuantumTls: true })).not.toThrow();
    expect(() => createSafeFetch({ requirePostQuantumTls: true, tlsGroups: "X25519:prime256v1" })).toThrow(/tlsGroups/);
    expect(() => createSafeFetch({ tlsGroups: "bad group!" })).toThrow(/tlsGroups/);
  });

  it("falls back to classical groups, or fails closed when required, when the runtime lacks the hybrid group", async () => {
    vi.doMock("node:tls", async (orig) => ({
      ...(await orig<typeof import("node:tls")>()),
      createSecureContext: () => {
        throw new Error("no such group");
      },
    }));
    const { createSafeFetch, postQuantumTlsSupported } = await import("../src/net/safe-fetch.js");
    expect(postQuantumTlsSupported()).toBe(false);
    expect(() => createSafeFetch()).not.toThrow();
    expect(() => createSafeFetch({ requirePostQuantumTls: true })).toThrowError(expect.objectContaining({ code: "post_quantum_tls_unavailable" }));
  });
});
