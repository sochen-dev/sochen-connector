import { createHash, randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

/** An in-process authorization server and MCP server on 127.0.0.1. No network. */
export class MockServer {
  server!: Server;
  origin = "";
  /** What the next metadata answers say; tests overwrite fields to simulate a hostile server. */
  asOverrides: Record<string, unknown> = {};
  prmOverrides: Record<string, unknown> = {};
  expiresIn = 3600;
  tokenDelayMs = 0;
  issParam = true;
  failRevoke = false;
  grantedScope = "data:read_write";
  /** Refresh requests answer invalid_client, as when the server forgot this application's registration. */
  rejectClient = false;
  /** Every access token this server has issued, in order. */
  issued: string[] = [];
  counts = { register: 0, authorize: 0, codeExchange: 0, refresh: 0, revoke: 0 };
  lastAuthorize: URLSearchParams | undefined;
  lastTokenBody: URLSearchParams | undefined;
  revoked: string[] = [];
  private clients = new Map<string, { redirectUris: string[] }>();
  private codes = new Map<string, { challenge: string; clientId: string; redirectUri: string; resource: string | null }>();
  private refreshTokens = new Set<string>();
  private accessTokens = new Set<string>();
  private n = 0;

  async start(): Promise<this> {
    this.server = createServer((req, res) => void this.handle(req, res));
    await new Promise<void>((r) => this.server.listen(0, "127.0.0.1", r));
    this.origin = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    return this;
  }
  async stop(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise((r) => this.server.close(r));
  }

  get issuer() {
    return this.origin;
  }
  get mcpUrl() {
    return `${this.origin}/mcp`;
  }
  /** Make every refresh token this server issued stop working. */
  revokeAllRefresh() {
    this.refreshTokens.clear();
  }
  accepts(token: string) {
    return this.accessTokens.has(token);
  }

  private json(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
    res.writeHead(status, { "content-type": "application/json", ...headers });
    res.end(JSON.stringify(body));
  }

  private async body(req: IncomingMessage): Promise<string> {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    return Buffer.concat(chunks).toString();
  }

  private mint(clientId: string) {
    const access = `at_${randomBytes(12).toString("hex")}`;
    const refresh = `rt_${randomBytes(12).toString("hex")}`;
    this.accessTokens.add(access);
    this.issued.push(access);
    this.refreshTokens.add(refresh);
    return { access_token: access, refresh_token: refresh, token_type: "Bearer", expires_in: this.expiresIn, scope: this.grantedScope, client_id: clientId };
  }

  private async handle(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url ?? "/", this.origin);
    const path = url.pathname;
    if (path.startsWith("/.well-known/oauth-protected-resource")) {
      return this.json(res, 200, { resource: this.mcpUrl, authorization_servers: [this.issuer], ...this.prmOverrides });
    }
    if (path.startsWith("/.well-known/oauth-authorization-server")) {
      return this.json(res, 200, {
        issuer: this.issuer,
        authorization_endpoint: `${this.origin}/authorize`,
        token_endpoint: `${this.origin}/token`,
        registration_endpoint: `${this.origin}/register`,
        revocation_endpoint: `${this.origin}/revoke`,
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        token_endpoint_auth_methods_supported: ["none"],
        code_challenge_methods_supported: ["S256"],
        authorization_response_iss_parameter_supported: true,
        ...this.asOverrides,
      });
    }
    if (path === "/register" && req.method === "POST") {
      this.counts.register += 1;
      const meta = JSON.parse(await this.body(req));
      const clientId = `client-${(this.n += 1)}`;
      this.clients.set(clientId, { redirectUris: meta.redirect_uris });
      return this.json(res, 201, { ...meta, client_id: clientId });
    }
    if (path === "/authorize") {
      this.counts.authorize += 1;
      this.lastAuthorize = url.searchParams;
      const q = url.searchParams;
      const client = this.clients.get(q.get("client_id") ?? "");
      if (!client || !client.redirectUris.includes(q.get("redirect_uri") ?? "") || q.get("code_challenge_method") !== "S256" || !q.get("code_challenge") || q.get("response_type") !== "code") {
        res.writeHead(400);
        return res.end("bad authorize request");
      }
      const code = `code_${randomBytes(12).toString("hex")}`;
      this.codes.set(code, { challenge: q.get("code_challenge")!, clientId: q.get("client_id")!, redirectUri: q.get("redirect_uri")!, resource: q.get("resource") });
      const back = new URL(q.get("redirect_uri")!);
      back.searchParams.set("code", code);
      back.searchParams.set("state", q.get("state") ?? "");
      if (this.issParam) back.searchParams.set("iss", this.issuer);
      res.writeHead(302, { location: back.toString() });
      return res.end();
    }
    if (path === "/token" && req.method === "POST") {
      const form = new URLSearchParams(await this.body(req));
      this.lastTokenBody = form;
      if (this.tokenDelayMs) await new Promise((r) => setTimeout(r, this.tokenDelayMs));
      if (form.get("grant_type") === "authorization_code") {
        this.counts.codeExchange += 1;
        const entry = this.codes.get(form.get("code") ?? "");
        this.codes.delete(form.get("code") ?? "");
        const verifier = form.get("code_verifier") ?? "";
        const challenge = createHash("sha256").update(verifier).digest("base64url");
        if (!entry || entry.challenge !== challenge || entry.redirectUri !== form.get("redirect_uri") || entry.clientId !== form.get("client_id")) {
          return this.json(res, 400, { error: "invalid_grant" });
        }
        return this.json(res, 200, this.mint(entry.clientId));
      }
      if (form.get("grant_type") === "refresh_token") {
        this.counts.refresh += 1;
        if (this.rejectClient) return this.json(res, 401, { error: "invalid_client" });
        const rt = form.get("refresh_token") ?? "";
        if (!this.refreshTokens.delete(rt)) return this.json(res, 400, { error: "invalid_grant" });
        return this.json(res, 200, this.mint(form.get("client_id") ?? ""));
      }
      return this.json(res, 400, { error: "unsupported_grant_type" });
    }
    if (path === "/revoke" && req.method === "POST") {
      this.counts.revoke += 1;
      if (this.failRevoke) {
        res.writeHead(500);
        return res.end();
      }
      const form = new URLSearchParams(await this.body(req));
      const token = form.get("token") ?? "";
      this.revoked.push(token);
      this.refreshTokens.delete(token);
      this.accessTokens.delete(token);
      res.writeHead(200);
      return res.end();
    }
    if (path === "/mcp") {
      const bearer = /^Bearer (.+)$/.exec(req.headers.authorization ?? "")?.[1];
      if (!bearer || !this.accessTokens.has(bearer)) {
        return this.json(res, 401, { error: "invalid_token" }, { "www-authenticate": `Bearer resource_metadata="${this.origin}/.well-known/oauth-protected-resource"` });
      }
      return this.json(res, 200, { jsonrpc: "2.0", id: 1, result: { ok: true } });
    }
    res.writeHead(404);
    res.end();
  }
}
