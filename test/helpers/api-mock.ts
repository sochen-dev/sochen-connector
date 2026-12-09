import { createHash, randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

/** A provider that is both an OAuth server (fixed clients, PKCE, rotation, revocation) and a small API. */
export class ApiMock {
  private server!: Server;
  origin = "";
  /** client id -> secret the provider accepts. */
  clients = new Map<string, string>();
  private codes = new Map<string, { challenge: string; clientId: string; redirectUri: string }>();
  private refresh = new Map<string, string>();
  private access = new Map<string, string>();
  authorizeQueries: URLSearchParams[] = [];
  tokenCalls: { grant: string; clientId: string; secretOk: boolean }[] = [];
  revoked: string[] = [];
  apiCalls: { path: string; method: string; auth: string | undefined; body: string }[] = [];
  expiresIn = 3600;
  tokenDelayMs = 0;
  failRevoke = false;
  private n = 0;

  async start(): Promise<this> {
    this.server = createServer((req, res) => void this.handle(req, res));
    await new Promise<void>((r) => this.server.listen(0, "127.0.0.1", r));
    this.origin = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    return this;
  }
  async stop(): Promise<void> {
    await new Promise((r) => this.server.close(r));
  }
  accepts(token: string) {
    return this.access.has(token);
  }
  /** The access token issued for a given client id. */
  issuedTo(token: string) {
    return this.access.get(token);
  }

  private async body(req: IncomingMessage) {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    return Buffer.concat(chunks).toString();
  }
  private json(res: ServerResponse, status: number, body: unknown) {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  }
  private mint(clientId: string) {
    const access = `at_${randomBytes(10).toString("hex")}`;
    const refresh = `rt_${randomBytes(10).toString("hex")}`;
    this.access.set(access, clientId);
    this.refresh.set(refresh, clientId);
    return { access_token: access, refresh_token: refresh, token_type: "Bearer", expires_in: this.expiresIn, scope: "testprov.read testprov.write" };
  }

  private async handle(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url ?? "/", this.origin);
    if (url.pathname === "/authorize") {
      const q = url.searchParams;
      this.authorizeQueries.push(q);
      const ok = this.clients.has(q.get("client_id") ?? "") && q.get("response_type") === "code" && q.get("code_challenge_method") === "S256" && !!q.get("code_challenge") && !!q.get("state");
      if (!ok) {
        res.writeHead(400);
        return res.end("bad authorize request");
      }
      const code = `code_${randomBytes(10).toString("hex")}`;
      this.codes.set(code, { challenge: q.get("code_challenge")!, clientId: q.get("client_id")!, redirectUri: q.get("redirect_uri")! });
      const back = new URL(q.get("redirect_uri")!);
      back.searchParams.set("code", code);
      back.searchParams.set("state", q.get("state")!);
      res.writeHead(302, { location: back.toString() });
      return res.end();
    }
    if (url.pathname === "/token" && req.method === "POST") {
      const form = new URLSearchParams(await this.body(req));
      if (this.tokenDelayMs) await new Promise((r) => setTimeout(r, this.tokenDelayMs));
      const clientId = form.get("client_id") ?? "";
      const secretOk = this.clients.get(clientId) === form.get("client_secret");
      const grant = form.get("grant_type") ?? "";
      this.tokenCalls.push({ grant, clientId, secretOk });
      if (!secretOk) return this.json(res, 401, { error: "invalid_client" });
      if (grant === "authorization_code") {
        const e = this.codes.get(form.get("code") ?? "");
        this.codes.delete(form.get("code") ?? "");
        const challenge = createHash("sha256").update(form.get("code_verifier") ?? "").digest("base64url");
        if (!e || e.challenge !== challenge || e.redirectUri !== form.get("redirect_uri") || e.clientId !== clientId) return this.json(res, 400, { error: "invalid_grant" });
        return this.json(res, 200, this.mint(clientId));
      }
      if (grant === "refresh_token") {
        const rt = form.get("refresh_token") ?? "";
        if (this.refresh.get(rt) !== clientId) return this.json(res, 400, { error: "invalid_grant" });
        this.refresh.delete(rt);
        return this.json(res, 200, this.mint(clientId));
      }
      return this.json(res, 400, { error: "unsupported_grant_type" });
    }
    if (url.pathname === "/revoke" && req.method === "POST") {
      if (this.failRevoke) {
        res.writeHead(500);
        return res.end();
      }
      const token = new URLSearchParams(await this.body(req)).get("token") ?? "";
      this.revoked.push(token);
      this.refresh.delete(token);
      this.access.delete(token);
      res.writeHead(200);
      return res.end();
    }
    if (url.pathname.startsWith("/api/")) {
      const auth = req.headers.authorization;
      const key = req.headers["x-api-key"];
      const body = await this.body(req);
      this.apiCalls.push({ path: url.pathname + url.search, method: req.method ?? "GET", auth: auth ?? (typeof key === "string" ? `key:${key}` : undefined), body });
      const bearer = /^Bearer (.+)$/.exec(auth ?? "")?.[1];
      const keyOk = typeof key === "string" && key === "good-key-123456";
      if ((!bearer || !this.access.has(bearer)) && !keyOk) return this.json(res, 401, { error: { code: "invalid_token", message: "secret detail the agent must not see" } });
      if (url.pathname === "/api/echo") return this.json(res, 200, { ok: true, q: Object.fromEntries(url.searchParams) });
      if (url.pathname === "/api/big") {
        res.writeHead(200, { "content-type": "application/json" });
        return res.end(`{"data":"${"x".repeat(7 * 1024 * 1024)}"}`);
      }
      if (url.pathname === "/api/long") return this.json(res, 200, { text: "y".repeat(200_000) });
      if (url.pathname === "/api/note" && req.method === "POST") return this.json(res, 200, { id: "n1", saved: true });
      if (url.pathname === "/api/limited") {
        res.writeHead(429, { "retry-after": "3" });
        return res.end();
      }
    }
    res.writeHead(404);
    res.end();
  }
}
