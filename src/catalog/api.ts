import type { z } from "zod";
import type { CardSpec } from "../cards/spec.js";
import type { Risk } from "../types.js";

/** Query values a request builder may set. `undefined` entries are skipped; arrays repeat the key. */
export type QueryValue = string | number | boolean | undefined | readonly (string | number | boolean)[];

/**
 * What a tool's request builder returns. Nothing here can name another host: `path` is resolved
 * against the app's pinned origin, and `origin` may only be one the app lists in `extraOrigins`.
 */
export interface ApiRequest {
  readonly method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  /** Starts with "/". Encode path parameters with `encodeURIComponent`. */
  readonly path: string;
  /** One of the app's `extraOrigins`. Default: the app's own origin. */
  readonly origin?: string;
  readonly query?: Readonly<Record<string, QueryValue>>;
  /** Sent as JSON. */
  readonly body?: unknown;
  /** Sent as is, with its own content type (multipart uploads). Not together with `body`. */
  readonly raw?: { readonly contentType: string; readonly data: string };
  /** Only `range` and `prefer` are accepted. */
  readonly headers?: Readonly<Record<string, string>>;
  /** Whatever the response shaper should also see (for instance a name read by an earlier request). Never sent. */
  readonly carry?: unknown;
}

export interface ShapeContext<I> {
  readonly input: I;
  readonly status: number;
  /** The response's content type, lower-cased, without parameters. */
  readonly contentType: string;
  /** The `carry` of the request that produced this answer. */
  readonly carry?: unknown;
}

/** One tool of an API app. Written for this library: names, wording and schemas are our own. */
export interface ApiTool<I = any> {
  /** snake_case. The agent sees `<app>__<name>`. */
  readonly name: string;
  /** What the agent reads: say what it does and what it returns. */
  readonly description: string;
  /** What the worst thing this tool can do is. `read` tools run without asking. */
  readonly risk: Risk;
  /** A zod object schema. Validated before anything is sent. */
  readonly input: z.ZodType<I>;
  /** The tool needs one of these granted scopes. When the person's grant has none of them the tool is not offered. Omit when the app's scopes all suffice. */
  readonly scopes?: readonly string[];
  readonly request: (input: I) => ApiRequest;
  /**
   * A second request built from the first one's answer, for tools that must look before they write (reply to
   * a message, move a file). It goes through the same origin pinning, token and policy as the first, which
   * is not a separate call: the person approved the tool once. Throw a ConnectorError to stop with that code.
   */
  readonly next?: (firstAnswer: unknown, input: I) => ApiRequest;
  /** Trims the provider's answer to what an agent needs. Receives parsed JSON, or text for non-JSON answers. */
  readonly shape?: (body: unknown, ctx: ShapeContext<I>) => unknown;
  /** One line for the approval page, in plain words ("Send an email to a@b.example"). Shown to the person, never logged. */
  readonly summarize?: (input: I) => string;
  /**
   * Draws the tool's answer as a card: `result` is what `shape` returned (already cut to size and with the
   * token removed), `input` what the tool was called with. No model is involved; return undefined for no card.
   */
  readonly card?: (result: any, input: I) => CardSpec | undefined;
  /**
   * For tools that need approval: a card that shows exactly what will happen, drawn from the validated input
   * the approval is bound to and nothing else. Say what the input does not show (a saved draft's text, who a
   * reply goes to) instead of guessing. Without one, the person is shown every field of the input by name.
   */
  readonly preview?: (input: I) => CardSpec;
}

/** Declares a tool with its input type inferred from the schema. */
export function defineApiTool<S extends z.ZodType>(tool: Omit<ApiTool<z.infer<S>>, "input"> & { readonly input: S }): ApiTool<z.infer<S>> {
  return tool as unknown as ApiTool<z.infer<S>>;
}

export interface OAuth2Auth {
  readonly type: "oauth2";
  /** Which OAuth client the host (or the person) supplies: "google", "microsoft", "slack". One client serves every app of a provider. */
  readonly provider: string;
  /** Pinned literally: no discovery. */
  readonly authorizationEndpoint: string;
  readonly tokenEndpoint: string;
  readonly revocationEndpoint?: string;
  readonly scopes: readonly string[];
  /** Send a PKCE S256 challenge. */
  readonly pkce: boolean;
  /** Extra authorization parameters (Google: access_type=offline, prompt=consent). They cannot replace the standard ones. */
  readonly extraAuthParams?: Readonly<Record<string, string>>;
  /** The client id and secret come from the host's `clients` (or the person's own), never from the catalog. */
  readonly clientFrom: "host";
  /** "slack": user tokens come back under `authed_user`, scopes are sent as `user_scope`, and revocation is `auth.revoke`. Default "standard". */
  readonly style?: "standard" | "slack";
}

export interface ApiKeyAuth {
  readonly type: "apiKey";
  /** The header the key goes in (with `scheme`, e.g. "Bearer", in front), or the query parameter. Exactly one. */
  readonly header?: string;
  readonly query?: string;
  readonly scheme?: string;
  /** Shown on the connector's page where the person pastes the key: where to find one. */
  readonly help: string;
}

export type ApiAuth = OAuth2Auth | ApiKeyAuth;

export interface ApiAppInput {
  readonly kind: "api";
  /** eve-style name: lowercase letters, digits and dashes, starting with a letter. */
  readonly id: string;
  readonly name: string;
  readonly description: string;
  /** The worst tool's risk. */
  readonly risk: Risk;
  readonly category?: string;
  readonly homepage: string;
  readonly icon?: string;
  /** The pinned origin every request goes to (scheme and host only). */
  readonly baseUrl: string;
  /** Other origins requests may go to. */
  readonly extraOrigins?: readonly string[];
  readonly auth: ApiAuth;
  readonly tools: readonly ApiTool[];
  /** The provider's own error code in a response, for providers that answer errors with a 200 (Slack). Undefined means "not an error". */
  readonly errorCode?: (status: number, body: unknown) => string | undefined;
  /** True when this answer means the token was rejected (so it is refreshed once, then the person signs in again). Default: status 401. */
  readonly authFailed?: (status: number, body: unknown) => boolean;
  /** The provider's public API docs the endpoints and scopes were taken from. */
  readonly docs: string;
}

export type ApiApp = Readonly<Omit<ApiAppInput, "tools" | "extraOrigins" | "auth">> & {
  readonly tools: readonly ApiTool[];
  readonly extraOrigins: readonly string[];
  readonly auth: ApiAuth;
};
