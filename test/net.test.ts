import { createServer } from "node:http";
import { createServer as createTcpServer, type AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { isBlockedAddress } from "../src/net/address.js";
import { checkUrl, createSafeFetch } from "../src/net/safe-fetch.js";

describe("address list", () => {
  it.each([
    "0.0.0.0", "10.1.2.3", "100.64.0.1", "100.127.255.255", "127.0.0.1", "169.254.169.254", "172.16.0.1", "172.31.255.255",
    "192.0.0.1", "192.168.1.1", "198.18.0.1", "198.19.255.255", "224.0.0.1", "239.255.255.255", "240.0.0.1", "255.255.255.255",
    "::", "::1", "fc00::1", "fd12::1", "fd00:ec2::254", "fe80::1", "febf::1", "fec0::1", "ff02::1", "2002:c000:204::1",
    "::ffff:127.0.0.1", "::ffff:10.0.0.1", "::ffff:7f00:1", "::ffff:a9fe:a9fe", "64:ff9b::7f00:1", "64:ff9b::a00:1", "64:ff9b::808:808", "::127.0.0.1", "::0.0.0.1", "::ffff:0:0:0", "64:ff9b:1::1", "2001::1", "2001:0:4136:e378:8000:63bf:3fff:fdd2", "2001:db8::1", "100::1", "192.88.99.1", "3fff::1",
    "not-an-ip", "fe80::1%eth0", "1.2.3",
  ])("blocks %s", (a) => expect(isBlockedAddress(a)).toBe(true));

  it.each(["8.8.8.8", "1.1.1.1", "100.63.255.255", "172.32.0.1", "192.0.3.1", "198.20.0.1", "2606:4700:4700::1111", "::ffff:8.8.8.8", "2001:4860:4860::8888", "2a00:1450:4001::1"])("allows %s", (a) =>
    expect(isBlockedAddress(a)).toBe(false),
  );
});

describe("url checks", () => {
  it("refuses http, userinfo, and numeric forms of private addresses", async () => {
    for (const u of ["http://example.com/", "https://user:pw@example.com/", "https://127.0.0.1/", "https://[::1]/", "https://169.254.169.254/latest", "https://2130706433/", "https://0x7f.1/", "https://[fd00:ec2::254]/"]) {
      await expect(checkUrl(u, { resolve: async () => ["8.8.8.8"] })).rejects.toMatchObject({ name: "ConnectorError" });
    }
  });

  it("requires every resolved address to be public", async () => {
    await expect(checkUrl("https://evil.example/", { resolve: async () => ["8.8.8.8", "10.0.0.5"] })).rejects.toThrow();
    await expect(checkUrl("https://evil.example/", { resolve: async () => [] })).rejects.toThrow();
    await expect(checkUrl("https://ok.example/", { resolve: async () => ["8.8.8.8", "2606:4700:4700::1111"] })).resolves.toBeTruthy();
  });

  it("allowInsecureLocalhost is refused in production", async () => {
    const was = process.env.NODE_ENV;
    process.env.NODE_ENV = "production";
    try {
      await expect(checkUrl("http://127.0.0.1/", { allowInsecureLocalhost: true })).rejects.toThrow(/production/);
    } finally {
      process.env.NODE_ENV = was;
    }
  });

  it("loopback is refused unless the test option is set", async () => {
    await expect(createSafeFetch()("http://127.0.0.1:1/")).rejects.toBeTruthy();
    await expect(createSafeFetch()("https://localhost/", { })).rejects.toBeTruthy();
  });
});

describe("safe fetch", () => {
  const servers: ReturnType<typeof createServer>[] = [];
  afterEach(() => servers.splice(0).forEach((s) => s.close()));
  async function serve(handler: Parameters<typeof createServer>[1]) {
    const s = createServer(handler);
    servers.push(s);
    await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
    return `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
  }

  it("refuses a redirect to a private or metadata address on any hop", async () => {
    const origin = await serve((req, res) => {
      if (req.url === "/meta") {
        res.writeHead(302, { location: "http://169.254.169.254/latest/meta-data" });
      } else if (req.url === "/two") {
        res.writeHead(302, { location: "/meta" });
      } else res.writeHead(200);
      res.end();
    });
    const f = createSafeFetch({ allowInsecureLocalhost: true, followRedirects: true });
    await expect(f(`${origin}/meta`)).rejects.toMatchObject({ code: "address_blocked" });
    await expect(f(`${origin}/two`)).rejects.toMatchObject({ code: "address_blocked" });
    expect((await f(`${origin}/ok`)).status).toBe(200);
  });

  it("never follows a redirect for a request with a body, or when redirects are off", async () => {
    const origin = await serve((_req, res) => {
      res.writeHead(307, { location: "/elsewhere" });
      res.end();
    });
    const follow = createSafeFetch({ allowInsecureLocalhost: true, followRedirects: true });
    await expect(follow(`${origin}/`, { method: "POST", body: "token=secret" })).rejects.toMatchObject({ code: "redirect_refused" });
    await expect(createSafeFetch({ allowInsecureLocalhost: true })(`${origin}/`)).rejects.toMatchObject({ code: "redirect_refused" });
  });

  it("stops after 5 redirects", async () => {
    const origin = await serve((req, res) => {
      res.writeHead(302, { location: `/${Number(req.url!.slice(1)) + 1}` });
      res.end();
    });
    await expect(createSafeFetch({ allowInsecureLocalhost: true, followRedirects: true })(`${origin}/0`)).rejects.toMatchObject({ code: "too_many_redirects" });
  });

  it("connects to the address it checked, with the original Host", async () => {
    let seenHost = "";
    const origin = await serve((req, res) => {
      seenHost = req.headers.host ?? "";
      res.end("hi");
    });
    const port = new URL(origin).port;
    let lookups = 0;
    const f = createSafeFetch({ allowInsecureLocalhost: true, resolve: async () => (lookups += 1, ["127.0.0.1"]) });
    const res = await f(`http://pinned.example:${port}/x`);
    expect(await res.text()).toBe("hi");
    expect(seenHost).toBe(`pinned.example:${port}`);
    expect(lookups).toBe(1);
  });

  it("caps response size and time", async () => {
    const origin = await serve((req, res) => {
      if (req.url === "/slow") return;
      res.write(Buffer.alloc(2000, 97));
      res.end(Buffer.alloc(2000, 97));
    });
    await expect(createSafeFetch({ allowInsecureLocalhost: true, maxBytes: 3000 })(`${origin}/big`)).rejects.toMatchObject({ code: "response_too_large" });
    await expect(createSafeFetch({ allowInsecureLocalhost: true, timeoutMs: 100 })(`${origin}/slow`)).rejects.toMatchObject({ code: "timeout" });
  });

  it("a slow name lookup ends at the caller's deadline, not the resolver's", async () => {
    const slow = () => new Promise<string[]>((r) => setTimeout(() => r(["93.184.216.34"]), 3000));
    const started = Date.now();
    await expect(createSafeFetch({ resolve: slow, timeoutMs: 5000 })("https://slow-dns.example/", { signal: AbortSignal.timeout(150) })).rejects.toMatchObject({ code: "aborted" });
    await expect(createSafeFetch({ resolve: slow, timeoutMs: 150 })("https://slow-dns.example/")).rejects.toMatchObject({ code: "timeout" });
    expect(Date.now() - started).toBeLessThan(1500);
  });

  it("an address that never completes its connection gives way to the next one", async () => {
    let connections = 0;
    const silent = createTcpServer(() => void (connections += 1)); // accepts, then says nothing (no TLS hello)
    await new Promise<void>((r) => silent.listen(0, "0.0.0.0", r));
    const port = (silent.address() as AddressInfo).port;
    const started = Date.now();
    const f = createSafeFetch({ allowInsecureLocalhost: true, resolve: async () => ["127.0.0.1", "127.0.0.2"], connectTimeoutMs: 150, timeoutMs: 5000 });
    await expect(f(`https://silent.example:${port}/`)).rejects.toMatchObject({ code: "connect_timeout" });
    expect(connections).toBe(2); // both addresses were tried
    expect(Date.now() - started).toBeLessThan(2000); // not the 5 s response time-out, twice
    silent.close();
  });
});
