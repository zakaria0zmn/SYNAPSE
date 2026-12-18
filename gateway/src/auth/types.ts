/**
 * Auth contract for the Local Bridge gateway.
 *
 * The gateway is both an OAuth 2.1 *resource server* (it protects /mcp and /api)
 * and a minimal *authorization server* for a single-owner deployment. ChatGPT and
 * Codex connect as public OAuth clients (CIMD or DCR, authorization-code + PKCE
 * S256). A long-lived "bypass" bearer token exists for server-to-server use by a
 * ChatGPT Site runtime and for the CLI. ChatGPT itself cannot send static API
 * keys, so the OAuth path is what the plugin uses.
 *
 * Implementations must not read process.env directly; all tunables arrive via
 * AuthServiceOptions so tests can drive them.
 */

import type { Database } from "bun:sqlite";

export interface AuthServiceOptions {
  db: Database;
  /** Public, stable origin of this gateway, e.g. https://bridge.example.com (no trailing slash). */
  publicUrl: string;
  /** Human label shown on the consent page, e.g. "ghost's development PC". */
  ownerLabel: string;
  /** Passphrase that unlocks the consent page. Hashed at rest, never logged. */
  ownerPassphrase: string;
  /** Access-token lifetime in seconds. Default 3600. */
  accessTokenTtlSeconds?: number;
  /** Refresh-token lifetime in seconds. Default 30 days. */
  refreshTokenTtlSeconds?: number;
  /** Names of OAuth scopes this server understands. Default: bridge.read, bridge.write, bridge.exec, bridge.agent. */
  scopes?: string[];
  /** Extra https hosts allowed as CIMD client_id origins. chatgpt.com and openai.com are always allowed. */
  allowedClientHosts?: string[];
  /** Custom fetch implementation for CIMD lookups (defaults to globalThis.fetch). */
  fetchFn?: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
  /** Invoked for every auth decision worth auditing. Must never throw. */
  audit?: (event: AuthAuditEvent) => void;
}

export interface AuthAuditEvent {
  kind:
    | "token.issue"
    | "token.refresh"
    | "token.revoke"
    | "token.reject"
    | "authorize.approve"
    | "authorize.deny"
    | "client.register"
    | "client.reject"
    | "bypass.mint";
  subject?: string;
  clientId?: string;
  detail?: string;
  remote?: string;
}

export interface Principal {
  /** Stable subject id, e.g. "owner" or a client-scoped id. */
  sub: string;
  scopes: string[];
  /** "oauth" for short-lived access tokens, "bypass" for the Site/CLI token. */
  kind: "oauth" | "bypass";
  /** Token record id, so individual tokens can be revoked. */
  tokenId?: string;
  clientId?: string;
  expiresAt?: number;
}

export interface TokenInfo {
  id: string;
  label: string;
  kind: "bypass";
  scopes: string[];
  createdAt: number;
  lastUsedAt: number | null;
  revokedAt: number | null;
}

export interface MintBypassOptions {
  label: string;
  scopes: string[];
  /** 0 or omitted means no expiry. */
  ttlDays?: number;
}

export interface AuthService {
  /**
   * Handles the authorization-server surface. Return null when the request is not
   * an auth route so the caller can continue routing.
   *
   * Required routes (all under publicUrl):
   *   GET  /.well-known/oauth-authorization-server
   *   GET  /.well-known/oauth-protected-resource
   *   GET  /.well-known/oauth-protected-resource/mcp
   *   POST /oauth/register                      (DCR, public client, no secret)
   *   GET  /oauth/authorize                     (consent page)
   *   POST /oauth/authorize                     (passphrase check, issues code)
   *   POST /oauth/token                         (authorization_code + PKCE, refresh_token)
   *   POST /oauth/revoke                        (RFC 7009)
   */
  handle(req: Request): Promise<Response | null>;

  /** Verifies a bearer token and, when requiredScope is given, that it is granted. */
  verify(token: string, requiredScope?: string): Promise<Principal | null>;
  /** Revalidates a persisted principal without needing the original bearer token. */
  isPrincipalActive(principal: Principal, requiredScope?: string): Promise<boolean>;

  mintBypass(opts: MintBypassOptions): Promise<{ token: string; id: string }>;
  listBypassTokens(): TokenInfo[];
  revokeBypassToken(id: string): boolean;
  /** Revokes every outstanding access/refresh token and bypass token. */
  revokeAll(): void;

  /** Test/ops helper: number of live access tokens. */
  stats(): { accessTokens: number; refreshTokens: number; bypassTokens: number; clients: number };
}
