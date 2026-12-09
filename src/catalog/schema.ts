import { z } from "zod";
import { RISKS } from "../types.js";
import type { ApiApp } from "./api.js";

const risk = z.enum(RISKS);
export const noControl = (s: string) => !/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/.test(s);

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);

/** https only, without credentials or fragment. With `allowLocal` (tests), plain http to loopback is accepted too. */
const urlOf = (allowLocal: boolean) =>
  z
    .string()
    .max(512)
    .refine((s) => {
      try {
        const u = new URL(s);
        const ok = u.protocol === "https:" || (allowLocal && u.protocol === "http:" && LOOPBACK.has(u.hostname));
        return ok && !u.username && !u.password && !u.hash && u.hostname.length > 0;
      } catch {
        return false;
      }
    }, "must be an https URL without credentials or fragment");

const text = (max: number) => z.string().min(1).max(max).refine(noControl, "no control characters");

/** A tool the catalog knows about. A bare risk, or a risk plus a pinned fingerprint of the tool's definition. */
const toolEntry = z.union([
  risk,
  z.object({ risk, sha256: z.string().regex(/^[0-9a-f]{64}$/, "lowercase hex sha-256") }).strict(),
]);

export function createCatalogSchema(allowLocal = false) {
  const httpsUrl = urlOf(allowLocal);
  return z
  .object({
    /** eve's connection-name rule: lowercase letters, digits and dashes, starting with a letter. We allow 32 characters. */
    kind: z.literal("mcp").optional(),
    id: z.string().regex(/^[a-z][a-z0-9-]{0,31}$/, "lowercase letters, digits and dashes, starting with a letter, at most 32 characters"),
    name: text(60),
    /** The MCP server, a literal string (never looked up at build or run time). */
    url: httpsUrl,
    /** The protected-resource identifier the server must advertise, when it differs from `url`. */
    resource: httpsUrl.optional(),
    /** The authorization server's issuer, exactly as its metadata states it. */
    issuer: httpsUrl,
    /** Extra origins the issuer's endpoints may live on (an issuer on another origin than its token endpoint). */
    endpointOrigins: z.array(httpsUrl).max(4).optional(),
    description: text(300),
    risk,
    /** A short grouping for a connectors page: "email", "calendar", "files", "chat"... */
    category: z.string().regex(/^[a-z][a-z-]{0,23}$/).optional(),
    tools: z.record(z.string().min(1).max(128), toolEntry).optional(),
    scopes: z.array(z.string().min(1).max(100)).max(30).optional(),
    /** Must be on the homepage's host: icons are not fetched from arbitrary places. */
    icon: httpsUrl.optional(),
    homepage: httpsUrl,
  })
  .strict()
  .superRefine((app, ctx) => {
    if (app.icon && new URL(app.icon).hostname !== new URL(app.homepage).hostname) {
      ctx.addIssue({ code: "custom", path: ["icon"], message: "icon must be on the homepage's host" });
    }
    for (const o of app.endpointOrigins ?? []) {
      const u = new URL(o);
      if (u.pathname !== "/" || u.search) ctx.addIssue({ code: "custom", path: ["endpointOrigins"], message: "origins only" });
    }
  });
}

export const catalogAppSchema = createCatalogSchema(false);

export type CatalogAppInput = z.input<typeof catalogAppSchema>;
export type ToolEntry = z.infer<typeof toolEntry>;
/** A remote MCP server that registers itself with the person's sign-in. */
export type McpApp = Readonly<Omit<z.infer<typeof catalogAppSchema>, "kind">> & { readonly kind: "mcp" };
/** What the catalog holds: remote MCP servers and API apps. */
export type CatalogApp = McpApp | ApiApp;
