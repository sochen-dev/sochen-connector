import type { AuthorizationServerMetadata } from "@modelcontextprotocol/sdk/shared/auth.js";

/** The authorization server, as validated against the catalog pin. Stored with the grant: drift means re-consent. */
export interface ValidatedServer {
  readonly issuer: string;
  readonly authorizationEndpoint: string;
  readonly tokenEndpoint: string;
  readonly registrationEndpoint?: string;
  readonly revocationEndpoint?: string;
  /** RFC 9207: the server says it sends `iss`, so the callback must carry it. */
  readonly issRequired: boolean;
  readonly cimdSupported: boolean;
  /** The reduced metadata the SDK helpers need (only fields we validated or that decide client auth). */
  readonly metadata: AuthorizationServerMetadata;
}

/** What a stored grant holds, sealed. */
export interface GrantPayload {
  readonly v: 1;
  readonly accessToken: string;
  readonly refreshToken?: string;
  readonly scope?: string;
  readonly server: ValidatedServer;
  /** The resource indicator sent to the server (RFC 8707). */
  readonly resource: string;
  /** The client id the tokens were issued to: a refresh token only works with the registration it came from. */
  readonly clientId?: string;
}

/** What a pending sign-in holds, sealed. */
export interface PendingPayload {
  readonly v: 1;
  /** Absent when the sign-in sends no PKCE challenge (some API providers) or is an API-key page. */
  readonly verifier?: string;
  readonly authorizeUrl: string;
  /** Where the browser goes when it is done. Absent: the connector shows its own page. */
  readonly callbackUrl?: string;
  readonly clientKey: string;
  readonly server: ValidatedServer;
  readonly resource: string;
  readonly scope?: string;
  /** Set when the person confirmed on the start page without a session in that browser: the callback then accepts a browser with none either. */
  readonly confirmedWithoutSession?: boolean;
}
