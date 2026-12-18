/**
 * Auth service implementation for the Local Bridge gateway.
 * Implements OAuth 2.1 authorization server + resource server with bypass tokens.
 */

import type { Database } from "bun:sqlite";
import { initDashboardSessions, clearDashboardSessions } from "./dashboard-sessions.ts";
import { base64urlDecode, base64urlEncode, verifyCodeChallenge } from "./pkce.ts";
import type {
  AuthAuditEvent,
  AuthService,
  AuthServiceOptions,
  MintBypassOptions,
  Principal,
  TokenInfo,
} from "./types.ts";

const DEFAULT_ACCESS_TOKEN_TTL = 3600;
const DEFAULT_REFRESH_TOKEN_TTL = 30 * 24 * 60 * 60;
const DEFAULT_SCOPES = ["bridge.read", "bridge.write", "bridge.exec", "bridge.agent"];
const CODE_TTL = 120;
const CLOCK_SKEW_SECONDS = 60;
const CIMD_TIMEOUT_MS = 5000;
const CIMD_MAX_BYTES = 64 * 1024;
const CIMD_CACHE_TTL_MS = 60 * 60 * 1000;
const ALLOWED_CIMD_HOSTS = ["chatgpt.com", "openai.com"];

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function generateRandomBytes(length: number): Uint8Array {
  return crypto.getRandomValues(new Uint8Array(length));
}

function generateId(): string {
  return base64urlEncode(generateRandomBytes(16));
}

function generateToken(): string {
  return "lb_" + base64urlEncode(generateRandomBytes(32));
}

function sha256Hex(data: string | Uint8Array): string {
  return new Bun.CryptoHasher("sha256").update(data).digest("hex");
}

/**
 * Constant-time passphrase verification supporting pre-hashed Argon2/bcrypt
 * values (written by `cli.ts init`) as well as plaintext config passphrases.
 */
export async function verifyPassphrase(candidate: string, stored: string): Promise<boolean> {
  if (!candidate || !stored) return false;
  if (stored.startsWith("$argon2") || stored.startsWith("$2")) {
    try {
      return await Bun.password.verify(candidate, stored);
    } catch {
      return false;
    }
  }
  const a = new Bun.CryptoHasher("sha256").update(candidate).digest();
  const b = new Bun.CryptoHasher("sha256").update(stored).digest();
  return crypto.timingSafeEqual(a, b);
}

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

function parseFormBody(body: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of new URLSearchParams(body)) {
    result[key] = value;
  }
  return result;
}

function isHttpsUrl(url: string): boolean {
  try {
    return new URL(url).protocol === "https:";
  } catch {
    return false;
  }
}

function isLocalhostRedirect(url: string): boolean {
  try {
    const u = new URL(url);
    return (
      (u.protocol === "http:" || u.protocol === "https:") &&
      (u.hostname === "127.0.0.1" || u.hostname === "localhost")
    );
  } catch {
    return false;
  }
}

function isValidRedirectUri(uri: unknown): uri is string {
  return typeof uri === "string" && (isHttpsUrl(uri) || isLocalhostRedirect(uri));
}

function isAllowedCimdHost(host: string, extraHosts: string[]): boolean {
  const lower = host.toLowerCase();
  const allowed = [...ALLOWED_CIMD_HOSTS, ...extraHosts]
    .map((h) => h.trim().toLowerCase().replace(/^\.+/, ""))
    .filter(Boolean);
  return allowed.some((allowedHost) => lower === allowedHost || lower.endsWith("." + allowedHost));
}

function normalizeResource(
  raw: string | null | undefined,
  publicUrl: string,
  resourceUrl: string,
): { ok: true; value: string } | { ok: false } {
  if (!raw) return { ok: true, value: resourceUrl };
  const trimmed = raw.replace(/\/+$/, "");
  if (trimmed === resourceUrl || trimmed === publicUrl) {
    return { ok: true, value: trimmed };
  }
  return { ok: false };
}

function audMatches(aud: unknown, resourceUrl: string, publicUrl: string): boolean {
  const check = (value: unknown) => typeof value === "string" && (value === resourceUrl || value === publicUrl);
  if (Array.isArray(aud)) return aud.some(check);
  return check(aud);
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS oauth_clients (
  client_id TEXT PRIMARY KEY,
  client_name TEXT,
  redirect_uris TEXT NOT NULL,
  client_id_metadata_document TEXT,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS oauth_codes (
  code TEXT PRIMARY KEY,
  client_id TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  scope TEXT NOT NULL,
  resource TEXT,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_oauth_codes_expires ON oauth_codes(expires_at);

CREATE TABLE IF NOT EXISTS oauth_access_tokens (
  jti TEXT PRIMARY KEY,
  client_id TEXT NOT NULL,
  sub TEXT NOT NULL,
  scope TEXT NOT NULL,
  resource TEXT,
  issued_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_oauth_access_tokens_expires ON oauth_access_tokens(expires_at);
CREATE INDEX IF NOT EXISTS idx_oauth_access_tokens_client ON oauth_access_tokens(client_id);

CREATE TABLE IF NOT EXISTS oauth_refresh_tokens (
  token_hash TEXT PRIMARY KEY,
  client_id TEXT NOT NULL,
  sub TEXT NOT NULL,
  scope TEXT NOT NULL,
  resource TEXT,
  access_jti TEXT NOT NULL,
  issued_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_oauth_refresh_tokens_expires ON oauth_refresh_tokens(expires_at);
CREATE INDEX IF NOT EXISTS idx_oauth_refresh_tokens_client ON oauth_refresh_tokens(client_id);

CREATE TABLE IF NOT EXISTS auth_bypass_tokens (
  token_hash TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  scopes TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_used_at INTEGER,
  expires_at INTEGER,
  revoked_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_auth_bypass_tokens_expires ON auth_bypass_tokens(expires_at);

CREATE TABLE IF NOT EXISTS auth_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS cimd_cache (
  client_id TEXT PRIMARY KEY,
  client_name TEXT,
  redirect_uris TEXT NOT NULL,
  fetched_at INTEGER NOT NULL
);
`;

function initSchema(db: Database): void {
  db.exec(SCHEMA);
  initDashboardSessions(db);
  const cols = db.query("PRAGMA table_info(cimd_cache)").all() as Array<{ name: string }>;
  if (!cols.some((c) => c.name === "client_name")) {
    db.exec("ALTER TABLE cimd_cache ADD COLUMN client_name TEXT");
  }
}

async function getOrCreateJwtSecret(db: Database): Promise<CryptoKey> {
  const row = db.query("SELECT value FROM auth_meta WHERE key = 'jwt_secret'").get() as
    | { value: string }
    | undefined;
  let raw: Uint8Array;
  if (row) {
    raw = base64urlDecode(row.value);
  } else {
    raw = generateRandomBytes(32);
    db.query("INSERT INTO auth_meta (key, value) VALUES ('jwt_secret', ?)").run(base64urlEncode(raw));
  }
  return crypto.subtle.importKey("raw", Uint8Array.from(raw).buffer, { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
    "verify",
  ]);
}

interface JwtPayload {
  iss?: string;
  sub?: string;
  aud?: string | string[];
  exp?: number;
  iat?: number;
  jti?: string;
  scope?: string;
  client_id?: string;
  [key: string]: unknown;
}

async function signJwt(payload: object, secret: CryptoKey): Promise<string> {
  const encodedHeader = base64urlEncode(encoder.encode(JSON.stringify({ alg: "HS256", typ: "JWT" })));
  const encodedPayload = base64urlEncode(encoder.encode(JSON.stringify(payload)));
  const signingInput = `${encodedHeader}.${encodedPayload}`;
  const signature = await crypto.subtle.sign("HMAC", secret, encoder.encode(signingInput));
  return `${signingInput}.${base64urlEncode(new Uint8Array(signature))}`;
}

async function verifyJwt(token: string, secret: CryptoKey): Promise<JwtPayload | null> {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const [headerB64, payloadB64, signatureB64] = parts;
  if (!headerB64 || !payloadB64 || !signatureB64) return null;

  let header: { alg?: unknown; typ?: unknown };
  try {
    header = JSON.parse(decoder.decode(base64urlDecode(headerB64))) as { alg?: unknown; typ?: unknown };
  } catch {
    return null;
  }
  if (header.alg !== "HS256") return null;

  const signingInput = `${headerB64}.${payloadB64}`;
  let signatureBytes: Uint8Array<ArrayBuffer>;
  try {
    signatureBytes = Uint8Array.from(base64urlDecode(signatureB64));
  } catch {
    return null;
  }
  const valid = await crypto.subtle.verify("HMAC", secret, signatureBytes, encoder.encode(signingInput));
  if (!valid) return null;

  try {
    return JSON.parse(decoder.decode(base64urlDecode(payloadB64))) as JwtPayload;
  } catch {
    return null;
  }
}

interface ResolvedClient {
  client_id: string;
  client_name: string | null;
  redirect_uris: string[];
}

interface CimdDocument {
  client_id?: unknown;
  redirect_uris?: unknown;
  client_name?: unknown;
}

async function fetchCimdDocument(
  clientId: string,
  allowedHosts: string[],
  fetchFn: NonNullable<AuthServiceOptions["fetchFn"]>,
): Promise<CimdDocument | null> {
  let url: URL;
  try {
    url = new URL(clientId);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.username || url.password) return null;
  if (!isAllowedCimdHost(url.hostname, allowedHosts)) return null;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), CIMD_TIMEOUT_MS);
  try {
    const response = await fetchFn(clientId, {
      method: "GET",
      signal: controller.signal,
      headers: { Accept: "application/json" },
      redirect: "manual",
    });
    if (response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400)) {
      return null;
    }
    if (!response.ok) return null;
    if (response.url) {
      try {
        const finalUrl = new URL(response.url);
        if (finalUrl.protocol !== "https:" || !isAllowedCimdHost(finalUrl.hostname, allowedHosts)) {
          return null;
        }
      } catch {
        return null;
      }
    }
    const contentLength = response.headers.get("content-length");
    if (contentLength && Number.parseInt(contentLength, 10) > CIMD_MAX_BYTES) return null;
    const text = await response.text();
    if (Buffer.byteLength(text, "utf8") > CIMD_MAX_BYTES) return null;

    const doc = JSON.parse(text) as CimdDocument;
    if (!doc || typeof doc !== "object") return null;
    if (doc.client_id !== undefined && doc.client_id !== clientId) return null;
    if (!Array.isArray(doc.redirect_uris) || doc.redirect_uris.length === 0) return null;
    if (!doc.redirect_uris.every(isValidRedirectUri)) return null;
    return doc;
  } catch {
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

export function createAuthService(opts: AuthServiceOptions): AuthService {
  const {
    db,
    publicUrl: rawPublicUrl,
    ownerLabel,
    ownerPassphrase,
    accessTokenTtlSeconds = DEFAULT_ACCESS_TOKEN_TTL,
    refreshTokenTtlSeconds = DEFAULT_REFRESH_TOKEN_TTL,
    scopes = DEFAULT_SCOPES,
    allowedClientHosts = [],
    fetchFn = globalThis.fetch,
    audit,
  } = opts;

  const publicUrl = rawPublicUrl.replace(/\/+$/, "");
  const resourceUrl = publicUrl + "/mcp";

  initSchema(db);
  const jwtSecretPromise = getOrCreateJwtSecret(db);
  const revocationGeneration = () =>
    (db.query("SELECT value FROM auth_meta WHERE key = ?").get("revocation_generation") as { value: string } | null)?.value ?? "0";

  function doAudit(event: AuthAuditEvent): void {
    if (!audit) return;
    try {
      audit(event);
    } catch {
      /* audit must never throw */
    }
  }

  function cleanExpired(): void {
    const nowSec = Math.floor(Date.now() / 1000);
    db.query("DELETE FROM oauth_codes WHERE expires_at < ?").run(nowSec);
    // Keep access token rows (including revocations) until past the clock-skew acceptance window.
    db.query("DELETE FROM oauth_access_tokens WHERE expires_at + ? < ?").run(CLOCK_SKEW_SECONDS, nowSec);
    db.query("DELETE FROM oauth_refresh_tokens WHERE expires_at < ?").run(nowSec);
    db.query("DELETE FROM auth_bypass_tokens WHERE expires_at IS NOT NULL AND expires_at < ?").run(nowSec);
    db.query("DELETE FROM cimd_cache WHERE fetched_at < ?").run(Date.now() - CIMD_CACHE_TTL_MS);
  }

  async function resolveClient(
    clientId: string | null,
  ): Promise<{ ok: true; client: ResolvedClient } | { ok: false; error: string; description: string }> {
    if (!clientId) {
      return { ok: false, error: "invalid_request", description: "Missing client_id" };
    }

    if (isHttpsUrl(clientId)) {
      let host: string;
      try {
        host = new URL(clientId).hostname;
      } catch {
        return { ok: false, error: "invalid_client", description: "Invalid CIMD client_id" };
      }
      if (!isAllowedCimdHost(host, allowedClientHosts)) {
        doAudit({ kind: "client.reject", clientId, detail: `CIMD host denied: ${host}` });
        return { ok: false, error: "invalid_client", description: "CIMD client host is not allowlisted" };
      }

      const cached = db
        .query("SELECT client_id, client_name, redirect_uris, fetched_at FROM cimd_cache WHERE client_id = ?")
        .get(clientId) as
        | { client_id: string; client_name: string | null; redirect_uris: string; fetched_at: number }
        | undefined;
      if (cached && cached.fetched_at >= Date.now() - CIMD_CACHE_TTL_MS) {
        return {
          ok: true,
          client: {
            client_id: cached.client_id,
            client_name: cached.client_name,
            redirect_uris: JSON.parse(cached.redirect_uris) as string[],
          },
        };
      }

      const doc = await fetchCimdDocument(clientId, allowedClientHosts, fetchFn);
      if (!doc) {
        doAudit({ kind: "client.reject", clientId, detail: "CIMD fetch or validation failed" });
        return { ok: false, error: "invalid_client", description: "Unable to validate CIMD metadata document" };
      }

      const clientName = typeof doc.client_name === "string" ? doc.client_name : null;
      const redirectUris = doc.redirect_uris as string[];
      db.query(
        "INSERT OR REPLACE INTO cimd_cache (client_id, client_name, redirect_uris, fetched_at) VALUES (?, ?, ?, ?)",
      ).run(clientId, clientName, JSON.stringify(redirectUris), Date.now());

      return {
        ok: true,
        client: { client_id: clientId, client_name: clientName, redirect_uris: redirectUris },
      };
    }

    const row = db
      .query("SELECT client_id, client_name, redirect_uris FROM oauth_clients WHERE client_id = ?")
      .get(clientId) as { client_id: string; client_name: string | null; redirect_uris: string } | undefined;

    if (!row) {
      doAudit({ kind: "client.reject", clientId, detail: "unknown client" });
      return { ok: false, error: "invalid_client", description: "Unknown client" };
    }

    return {
      ok: true,
      client: {
        client_id: row.client_id,
        client_name: row.client_name,
        redirect_uris: JSON.parse(row.redirect_uris) as string[],
      },
    };
  }

  async function handleMetadata(req: Request): Promise<Response | null> {
    if (req.method !== "GET") return null;
    const { pathname } = new URL(req.url);

    if (pathname === "/.well-known/oauth-authorization-server") {
      return Response.json(
        {
          issuer: publicUrl,
          authorization_endpoint: publicUrl + "/oauth/authorize",
          token_endpoint: publicUrl + "/oauth/token",
          registration_endpoint: publicUrl + "/oauth/register",
          revocation_endpoint: publicUrl + "/oauth/revoke",
          response_types_supported: ["code"],
          grant_types_supported: ["authorization_code", "refresh_token"],
          code_challenge_methods_supported: ["S256"],
          token_endpoint_auth_methods_supported: ["none"],
          scopes_supported: scopes,
          client_id_metadata_document_supported: true,
        },
        { headers: { "Cache-Control": "public, max-age=3600" } },
      );
    }

    if (pathname === "/.well-known/oauth-protected-resource" || pathname === "/.well-known/oauth-protected-resource/mcp") {
      return Response.json(
        {
          resource: resourceUrl,
          authorization_servers: [publicUrl],
          bearer_methods_supported: ["header"],
          scopes_supported: scopes,
        },
        { headers: { "Cache-Control": "public, max-age=3600" } },
      );
    }

    return null;
  }

  async function handleRegister(req: Request): Promise<Response> {
    let body: Record<string, unknown>;
    try {
      body = (await req.json()) as Record<string, unknown>;
    } catch {
      return oauthError("invalid_request", "Invalid JSON body", 400);
    }

    const redirectUris = body.redirect_uris;
    if (!Array.isArray(redirectUris) || redirectUris.length === 0) {
      return oauthError("invalid_request", "redirect_uris required", 400);
    }
    for (const uri of redirectUris) {
      if (!isValidRedirectUri(uri)) {
        return oauthError("invalid_request", "Invalid redirect_uri: must be HTTPS or localhost", 400);
      }
    }

    const clientName = typeof body.client_name === "string" ? body.client_name : undefined;
    const clientId = generateId();

    db.query(
      "INSERT INTO oauth_clients (client_id, client_name, redirect_uris, created_at) VALUES (?, ?, ?, ?)",
    ).run(clientId, clientName ?? null, JSON.stringify(redirectUris), Math.floor(Date.now() / 1000));

    doAudit({ kind: "client.register", clientId, detail: clientName });

    return Response.json(
      {
        client_id: clientId,
        client_name: clientName,
        redirect_uris: redirectUris,
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
      },
      { status: 201 },
    );
  }

  async function handleAuthorizeGet(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const clientId = url.searchParams.get("client_id");
    const redirectUri = url.searchParams.get("redirect_uri");
    const responseType = url.searchParams.get("response_type");
    const scope = url.searchParams.get("scope") ?? "";
    const state = url.searchParams.get("state");
    const codeChallenge = url.searchParams.get("code_challenge");
    const codeChallengeMethod = url.searchParams.get("code_challenge_method");
    const resourceParam = url.searchParams.get("resource");

    // Validate client_id and redirect_uri BEFORE issuing any error redirect (RFC 6749 §4.1.2.1).
    const resolved = await resolveClient(clientId);
    if (!resolved.ok) {
      return oauthError(resolved.error, resolved.description, 400);
    }
    const { client } = resolved;
    if (!redirectUri || !client.redirect_uris.includes(redirectUri)) {
      return oauthError("invalid_request", "Invalid or unregistered redirect_uri", 400);
    }

    if (responseType !== "code") {
      return redirectError(redirectUri, "unsupported_response_type", "response_type must be code", state);
    }
    if (!codeChallenge || codeChallengeMethod !== "S256") {
      return redirectError(redirectUri, "invalid_request", "PKCE S256 required", state);
    }

    const requestedScopes = scope.split(" ").filter(Boolean);
    for (const s of requestedScopes) {
      if (!scopes.includes(s)) {
        return redirectError(redirectUri, "invalid_scope", `Unknown scope: ${s}`, state);
      }
    }

    const normResource = normalizeResource(resourceParam, publicUrl, resourceUrl);
    if (!normResource.ok) {
      return redirectError(redirectUri, "invalid_target", "Requested resource does not match this server", state);
    }

    const html = renderConsentPage({
      clientId: escapeHtml(client.client_id),
      clientName: escapeHtml(client.client_name ?? client.client_id),
      redirectUri: escapeHtml(redirectUri),
      scope: escapeHtml(scope),
      state: escapeHtml(state ?? ""),
      codeChallenge: escapeHtml(codeChallenge),
      resource: escapeHtml(normResource.value),
      ownerLabel: escapeHtml(ownerLabel),
    });

    return new Response(html, {
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "X-Frame-Options": "DENY",
        "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'",
      },
    });
  }

  async function handleAuthorizePost(req: Request): Promise<Response> {
    let formData: FormData;
    try {
      formData = await req.formData();
    } catch {
      return oauthError("invalid_request", "Invalid form body", 400);
    }

    const str = (key: string): string => {
      const value = formData.get(key);
      return typeof value === "string" ? value : "";
    };

    const clientId = str("client_id");
    const redirectUri = str("redirect_uri");
    const scope = str("scope");
    const state = str("state");
    const codeChallenge = str("code_challenge");
    const resourceParam = str("resource");
    const passphrase = str("passphrase");

    const resolved = await resolveClient(clientId);
    if (!resolved.ok) {
      return oauthError(resolved.error, resolved.description, 400);
    }
    const { client } = resolved;
    if (!redirectUri || !client.redirect_uris.includes(redirectUri)) {
      return oauthError("invalid_request", "Invalid or unregistered redirect_uri", 400);
    }

    const validPassphrase = await verifyPassphrase(passphrase, ownerPassphrase);
    if (!validPassphrase) {
      doAudit({
        kind: "authorize.deny",
        clientId,
        detail: "passphrase mismatch",
        remote: req.headers.get("x-forwarded-for") ?? undefined,
      });
      return new Response(renderErrorPage("Invalid passphrase"), {
        status: 403,
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "X-Frame-Options": "DENY",
          "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'",
        },
      });
    }

    if (!codeChallenge) {
      return redirectError(redirectUri, "invalid_request", "PKCE S256 code_challenge required", state || null);
    }

    const requestedScopes = scope.split(" ").filter(Boolean);
    for (const s of requestedScopes) {
      if (!scopes.includes(s)) {
        return redirectError(redirectUri, "invalid_scope", `Unknown scope: ${s}`, state || null);
      }
    }

    const normResource = normalizeResource(resourceParam || null, publicUrl, resourceUrl);
    if (!normResource.ok) {
      return redirectError(redirectUri, "invalid_target", "Requested resource does not match this server", state || null);
    }

    const code = generateId();
    const nowSec = Math.floor(Date.now() / 1000);
    const expiresAt = nowSec + CODE_TTL;

    db.query(
      "INSERT INTO oauth_codes (code, client_id, redirect_uri, code_challenge, scope, resource, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    ).run(code, clientId, redirectUri, codeChallenge, scope, normResource.value, expiresAt, nowSec);

    doAudit({
      kind: "authorize.approve",
      clientId,
      detail: `scopes: ${scope}`,
      remote: req.headers.get("x-forwarded-for") ?? undefined,
    });

    const redirectUrl = new URL(redirectUri);
    redirectUrl.searchParams.set("code", code);
    if (state) redirectUrl.searchParams.set("state", state);

    return Response.redirect(redirectUrl.toString(), 302);
  }

  async function handleToken(req: Request): Promise<Response> {
    const contentType = req.headers.get("content-type") ?? "";
    if (!contentType.includes("application/x-www-form-urlencoded")) {
      return oauthError("invalid_request", "Content-Type must be application/x-www-form-urlencoded", 400);
    }

    const params = parseFormBody(await req.text());
    if (params.grant_type === "authorization_code") {
      return handleAuthorizationCodeGrant(params);
    }
    if (params.grant_type === "refresh_token") {
      return handleRefreshTokenGrant(params);
    }
    return oauthError("unsupported_grant_type", `Unsupported grant_type: ${params.grant_type}`, 400);
  }

  async function handleAuthorizationCodeGrant(params: Record<string, string>): Promise<Response> {
    const grantGeneration = revocationGeneration();
    const { code, client_id: clientId, redirect_uri: redirectUri, code_verifier: codeVerifier, resource } = params;

    if (!code || !clientId || !redirectUri || !codeVerifier) {
      return oauthError("invalid_request", "Missing required parameters", 400);
    }

    const codeRow = db
      .query(
        "SELECT code, client_id, redirect_uri, code_challenge, scope, resource, expires_at FROM oauth_codes WHERE code = ?",
      )
      .get(code) as
      | {
          code: string;
          client_id: string;
          redirect_uri: string;
          code_challenge: string;
          scope: string;
          resource: string | null;
          expires_at: number;
        }
      | undefined;

    const nowSec = Math.floor(Date.now() / 1000);
    if (!codeRow) {
      doAudit({ kind: "token.reject", clientId, detail: "invalid code" });
      return oauthError("invalid_grant", "Invalid or expired code", 400);
    }
    if (codeRow.expires_at < nowSec) {
      db.query("DELETE FROM oauth_codes WHERE code = ?").run(code);
      doAudit({ kind: "token.reject", clientId, detail: "expired code" });
      return oauthError("invalid_grant", "Code expired", 400);
    }
    if (codeRow.client_id !== clientId || codeRow.redirect_uri !== redirectUri) {
      doAudit({ kind: "token.reject", clientId, detail: "client or redirect_uri mismatch" });
      return oauthError("invalid_grant", "Client/redirect mismatch", 400);
    }

    const boundResource = codeRow.resource ?? resourceUrl;
    if (resource) {
      const norm = normalizeResource(resource, publicUrl, resourceUrl);
      if (!norm.ok || norm.value !== boundResource) {
        doAudit({ kind: "token.reject", clientId, detail: "resource mismatch" });
        return oauthError("invalid_target", "Resource parameter mismatch", 400);
      }
    }

    if (!(await verifyCodeChallenge(codeRow.code_challenge, codeVerifier))) {
      doAudit({ kind: "token.reject", clientId, detail: "invalid PKCE verifier" });
      return oauthError("invalid_grant", "Invalid PKCE verifier", 400);
    }

    const consumed = db.query("DELETE FROM oauth_codes WHERE code = ?").run(code);
    if (consumed.changes === 0) {
      return oauthError("invalid_grant", "Code already used", 400);
    }

    return issueTokens(codeRow.client_id, "owner", codeRow.scope, boundResource, grantGeneration);
  }

  async function handleRefreshTokenGrant(params: Record<string, string>): Promise<Response> {
    const grantGeneration = revocationGeneration();
    const { refresh_token: refreshToken, client_id: clientId, resource } = params;
    if (!refreshToken || !clientId) {
      return oauthError("invalid_request", "Missing required parameters", 400);
    }

    const tokenHash = sha256Hex(refreshToken);
    const rtRow = db
      .query(
        "SELECT token_hash, client_id, sub, scope, resource, access_jti, expires_at, revoked_at FROM oauth_refresh_tokens WHERE token_hash = ?",
      )
      .get(tokenHash) as
      | {
          token_hash: string;
          client_id: string;
          sub: string;
          scope: string;
          resource: string | null;
          access_jti: string;
          expires_at: number;
          revoked_at: number | null;
        }
      | undefined;

    const nowSec = Math.floor(Date.now() / 1000);
    if (!rtRow) {
      doAudit({ kind: "token.reject", clientId, detail: "unknown refresh token" });
      return oauthError("invalid_grant", "Invalid refresh token", 400);
    }
    if (rtRow.client_id !== clientId) {
      doAudit({ kind: "token.reject", clientId, subject: rtRow.sub, detail: "refresh client mismatch" });
      return oauthError("invalid_grant", "Client mismatch", 400);
    }
    if (rtRow.revoked_at) {
      // Refresh token replay: revoke active tokens for this client/subject family.
      db.transaction(() => {
        db.query("UPDATE oauth_refresh_tokens SET revoked_at = ? WHERE client_id = ? AND sub = ? AND revoked_at IS NULL").run(
          nowSec,
          rtRow.client_id,
          rtRow.sub,
        );
        db.query("UPDATE oauth_access_tokens SET revoked_at = ? WHERE client_id = ? AND sub = ? AND revoked_at IS NULL").run(
          nowSec,
          rtRow.client_id,
          rtRow.sub,
        );
      })();
      doAudit({ kind: "token.reject", clientId, subject: rtRow.sub, detail: "refresh token replay" });
      return oauthError("invalid_grant", "Refresh token revoked", 400);
    }
    if (rtRow.expires_at < nowSec) {
      doAudit({ kind: "token.reject", clientId, subject: rtRow.sub, detail: "refresh token expired" });
      return oauthError("invalid_grant", "Refresh token expired", 400);
    }

    const boundResource = rtRow.resource ?? resourceUrl;
    if (resource) {
      const norm = normalizeResource(resource, publicUrl, resourceUrl);
      if (!norm.ok || norm.value !== boundResource) {
        return oauthError("invalid_target", "Resource parameter mismatch", 400);
      }
    }

    const rotated = db.transaction(() => {
      const res = db
        .query("UPDATE oauth_refresh_tokens SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL")
        .run(nowSec, tokenHash);
      if (res.changes === 0) return false;
      db.query("UPDATE oauth_access_tokens SET revoked_at = ? WHERE jti = ? AND revoked_at IS NULL").run(
        nowSec,
        rtRow.access_jti,
      );
      return true;
    })();

    if (!rotated) {
      return oauthError("invalid_grant", "Refresh token revoked", 400);
    }

    doAudit({ kind: "token.refresh", clientId, subject: rtRow.sub, detail: `scope: ${rtRow.scope}` });
    return issueTokens(rtRow.client_id, rtRow.sub, rtRow.scope, boundResource, grantGeneration);
  }

  async function issueTokens(
    clientId: string,
    sub: string,
    scope: string,
    resource: string | null,
    grantGeneration: string,
  ): Promise<Response> {
    const secret = await jwtSecretPromise;
    const nowSec = Math.floor(Date.now() / 1000);
    const jti = generateId();
    const accessExpiresAt = nowSec + accessTokenTtlSeconds;
    const refreshExpiresAt = nowSec + refreshTokenTtlSeconds;
    const audience = resource ?? resourceUrl;

    const accessToken = await signJwt(
      {
        iss: publicUrl,
        aud: audience,
        sub,
        scope,
        exp: accessExpiresAt,
        iat: nowSec,
        jti,
      },
      secret,
    );
    const refreshToken = generateToken();
    const refreshTokenHash = sha256Hex(refreshToken);

    const issued = db.transaction(() => {
      // Signatures are prepared outside the transaction. Recheck under the write
      // lock so a grant that started before revoke-all cannot recreate a session.
      if (grantGeneration !== revocationGeneration()) return false;
      db.query(
        "INSERT INTO oauth_access_tokens (jti, client_id, sub, scope, resource, issued_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      ).run(jti, clientId, sub, scope, audience, nowSec, accessExpiresAt);

      db.query(
        "INSERT INTO oauth_refresh_tokens (token_hash, client_id, sub, scope, resource, access_jti, issued_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      ).run(refreshTokenHash, clientId, sub, scope, audience, jti, nowSec, refreshExpiresAt);
      return true;
    }).immediate();
    if (!issued) return oauthError("invalid_grant", "Credentials were revoked; sign in again", 400);

    doAudit({ kind: "token.issue", clientId, subject: sub, detail: `scope: ${scope}` });

    return Response.json(
      {
        access_token: accessToken,
        token_type: "Bearer",
        expires_in: accessTokenTtlSeconds,
        scope,
        refresh_token: refreshToken,
      },
      { headers: { "Cache-Control": "no-store" } },
    );
  }

  async function handleRevoke(req: Request): Promise<Response> {
    const contentType = req.headers.get("content-type") ?? "";
    if (!contentType.includes("application/x-www-form-urlencoded")) {
      return new Response(null, { status: 200 });
    }

    const params = parseFormBody(await req.text());
    const token = params.token;
    const hint = params.token_type_hint;
    if (!token) return new Response(null, { status: 200 });

    const nowSec = Math.floor(Date.now() / 1000);

    if (hint === "access_token" || (hint !== "refresh_token" && token.includes("."))) {
      const secret = await jwtSecretPromise;
      const payload = await verifyJwt(token, secret);
      if (payload && typeof payload.jti === "string" && payload.iss === publicUrl) {
        db.query("UPDATE oauth_access_tokens SET revoked_at = ? WHERE jti = ? AND revoked_at IS NULL").run(
          nowSec,
          payload.jti,
        );
        doAudit({ kind: "token.revoke", detail: `jti: ${payload.jti}` });
      }
    }

    if (hint === "refresh_token" || (hint !== "access_token" && !token.includes("."))) {
      const tokenHash = sha256Hex(token);
      const res = db
        .query("UPDATE oauth_refresh_tokens SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL")
        .run(nowSec, tokenHash);
      if (res.changes > 0) {
        doAudit({ kind: "token.revoke", detail: "refresh_token" });
      }
    }

    return new Response(null, { status: 200 });
  }

  async function verify(token: string, requiredScope?: string): Promise<Principal | null> {
    cleanExpired();

    if (token.startsWith("lb_")) {
      const tokenHash = sha256Hex(token);
      const row = db
        .query(
          "SELECT token_hash, label, scopes, last_used_at, expires_at, revoked_at FROM auth_bypass_tokens WHERE token_hash = ?",
        )
        .get(tokenHash) as
        | {
            token_hash: string;
            label: string;
            scopes: string;
            last_used_at: number | null;
            expires_at: number | null;
            revoked_at: number | null;
          }
        | undefined;

      if (!row || row.revoked_at) return null;
      const nowSec = Math.floor(Date.now() / 1000);
      if (row.expires_at && row.expires_at < nowSec) return null;

      const tokenScopes = JSON.parse(row.scopes) as string[];
      if (requiredScope && !tokenScopes.includes(requiredScope)) return null;

      if (!row.last_used_at || nowSec - row.last_used_at >= 60) {
        db.query("UPDATE auth_bypass_tokens SET last_used_at = ? WHERE token_hash = ?").run(nowSec, tokenHash);
      }

      return {
        sub: "bypass:" + row.label,
        scopes: tokenScopes,
        kind: "bypass",
        tokenId: row.token_hash,
        expiresAt: row.expires_at ?? undefined,
      };
    }

    const secret = await jwtSecretPromise;
    const payload = await verifyJwt(token, secret);
    if (!payload) return null;

    const nowSec = Math.floor(Date.now() / 1000);
    if (typeof payload.exp !== "number" || payload.exp + CLOCK_SKEW_SECONDS < nowSec) return null;
    if (typeof payload.iat === "number" && payload.iat - CLOCK_SKEW_SECONDS > nowSec) return null;
    if (payload.iss !== publicUrl) return null;
    if (!audMatches(payload.aud, resourceUrl, publicUrl)) return null;
    if (typeof payload.jti !== "string" || payload.jti.length === 0) return null;

    const revoked = db
      .query("SELECT 1 FROM oauth_access_tokens WHERE jti = ? AND revoked_at IS NOT NULL")
      .get(payload.jti);
    if (revoked) return null;

    const tokenScopes = typeof payload.scope === "string" ? payload.scope.split(" ").filter(Boolean) : [];
    if (requiredScope && !tokenScopes.includes(requiredScope)) return null;

    return {
      sub: typeof payload.sub === "string" ? payload.sub : "unknown",
      scopes: tokenScopes,
      kind: "oauth",
      tokenId: payload.jti,
      clientId: undefined,
      expiresAt: payload.exp,
    };
  }

  async function mintBypass(options: MintBypassOptions): Promise<{ token: string; id: string }> {
    const token = generateToken();
    const tokenHash = sha256Hex(token);
    const nowSec = Math.floor(Date.now() / 1000);
    const expiresAt = options.ttlDays && options.ttlDays > 0 ? nowSec + options.ttlDays * 24 * 60 * 60 : null;

    db.query(
      "INSERT INTO auth_bypass_tokens (token_hash, label, scopes, created_at, expires_at) VALUES (?, ?, ?, ?, ?)",
    ).run(tokenHash, options.label, JSON.stringify(options.scopes), nowSec, expiresAt);

    doAudit({
      kind: "bypass.mint",
      subject: "bypass:" + options.label,
      detail: `scopes: ${options.scopes.join(" ")}`,
    });

    return { token, id: tokenHash };
  }

  function listBypassTokens(): TokenInfo[] {
    cleanExpired();
    const rows = db
      .query(
        "SELECT token_hash, label, scopes, created_at, last_used_at, revoked_at FROM auth_bypass_tokens ORDER BY created_at DESC, rowid DESC",
      )
      .all() as Array<{
      token_hash: string;
      label: string;
      scopes: string;
      created_at: number;
      last_used_at: number | null;
      revoked_at: number | null;
    }>;

    return rows.map((r) => ({
      id: r.token_hash,
      label: r.label,
      kind: "bypass" as const,
      scopes: JSON.parse(r.scopes) as string[],
      createdAt: r.created_at * 1000,
      lastUsedAt: r.last_used_at ? r.last_used_at * 1000 : null,
      revokedAt: r.revoked_at ? r.revoked_at * 1000 : null,
    }));
  }

  function revokeBypassToken(id: string): boolean {
    const nowSec = Math.floor(Date.now() / 1000);
    const res = db
      .query("UPDATE auth_bypass_tokens SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL")
      .run(nowSec, id);
    if (res.changes > 0) {
      doAudit({ kind: "token.revoke", detail: `bypass: ${id.slice(0, 12)}` });
      return true;
    }
    return false;
  }

  function revokeAll(): void {
    const nowSec = Math.floor(Date.now() / 1000);
    db.transaction(() => {
      db.query("UPDATE oauth_access_tokens SET revoked_at = ? WHERE revoked_at IS NULL").run(nowSec);
      db.query("UPDATE oauth_refresh_tokens SET revoked_at = ? WHERE revoked_at IS NULL").run(nowSec);
      db.query("UPDATE auth_bypass_tokens SET revoked_at = ? WHERE revoked_at IS NULL").run(nowSec);
      db.run("DELETE FROM oauth_codes");
      clearDashboardSessions(db);
      db.run("INSERT INTO auth_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        ["revocation_generation", generateId()]);
    })();
    doAudit({ kind: "token.revoke", detail: "revokeAll" });
  }

  function stats(): { accessTokens: number; refreshTokens: number; bypassTokens: number; clients: number } {
    cleanExpired();
    const nowSec = Math.floor(Date.now() / 1000);
    const accessTokens = (
      db
        .query("SELECT COUNT(*) as c FROM oauth_access_tokens WHERE revoked_at IS NULL AND expires_at >= ?")
        .get(nowSec) as { c: number }
    ).c;
    const refreshTokens = (
      db
        .query("SELECT COUNT(*) as c FROM oauth_refresh_tokens WHERE revoked_at IS NULL AND expires_at >= ?")
        .get(nowSec) as { c: number }
    ).c;
    const bypassTokens = (
      db
        .query(
          "SELECT COUNT(*) as c FROM auth_bypass_tokens WHERE revoked_at IS NULL AND (expires_at IS NULL OR expires_at >= ?)",
        )
        .get(nowSec) as { c: number }
    ).c;
    const clients = (db.query("SELECT COUNT(*) as c FROM oauth_clients").get() as { c: number }).c;
    return { accessTokens, refreshTokens, bypassTokens, clients };
  }

  async function handle(req: Request): Promise<Response | null> {
    const url = new URL(req.url);

    const metaResponse = await handleMetadata(req);
    if (metaResponse) return metaResponse;

    if (url.pathname === "/oauth/register" && req.method === "POST") {
      return handleRegister(req);
    }
    if (url.pathname === "/oauth/authorize" && req.method === "GET") {
      return handleAuthorizeGet(req);
    }
    if (url.pathname === "/oauth/authorize" && req.method === "POST") {
      return handleAuthorizePost(req);
    }
    if (url.pathname === "/oauth/token" && req.method === "POST") {
      return handleToken(req);
    }
    if (url.pathname === "/oauth/revoke" && req.method === "POST") {
      return handleRevoke(req);
    }

    return null;
  }

  /**
   * Revalidate a persisted principal without the original bearer token. This is
   * deliberately a read-only check: revocation and expiry take effect immediately.
   */
  async function isPrincipalActive(principal: Principal, requiredScope?: string): Promise<boolean> {
    if (requiredScope && !principal.scopes.includes(requiredScope)) return false;
    if (!principal.tokenId) return false;
    const now = Math.floor(Date.now() / 1000);
    if (principal.kind === "bypass") {
      const row = db.query(
        "SELECT scopes, expires_at, revoked_at FROM auth_bypass_tokens WHERE token_hash = ?",
      ).get(principal.tokenId) as { scopes: string; expires_at: number | null; revoked_at: number | null } | null;
      if (!row || row.revoked_at != null || (row.expires_at != null && row.expires_at <= now)) return false;
      if (requiredScope) {
        let scopes: unknown;
        try {
          scopes = JSON.parse(row.scopes);
        } catch {
          return false;
        }
        if (!Array.isArray(scopes) || !scopes.includes(requiredScope)) return false;
      }
      return true;
    }
    const row = db.query(
      "SELECT expires_at, revoked_at FROM oauth_access_tokens WHERE jti = ?",
    ).get(principal.tokenId) as { expires_at: number | null; revoked_at: number | null } | null;
    return !!row && row.revoked_at == null && (row.expires_at == null || row.expires_at > now);
  }

  return {
    handle,
    verify,
    isPrincipalActive,
    mintBypass,
    listBypassTokens,
    revokeBypassToken,
    revokeAll,
    stats,
  };
}

function oauthError(error: string, description: string, status: number): Response {
  return Response.json({ error, error_description: description }, { status });
}

function redirectError(
  redirectUri: string,
  error: string,
  description: string,
  state: string | null,
): Response {
  try {
    const url = new URL(redirectUri);
    url.searchParams.set("error", error);
    url.searchParams.set("error_description", description);
    if (state) url.searchParams.set("state", state);
    return Response.redirect(url.toString(), 302);
  } catch {
    return oauthError(error, description, 400);
  }
}

function renderConsentPage(params: {
  clientId: string;
  clientName: string;
  redirectUri: string;
  scope: string;
  state: string;
  codeChallenge: string;
  resource: string;
  ownerLabel: string;
}): string {
  const scopesList = params.scope
    .split(" ")
    .filter(Boolean)
    .map((s) => `<li>${escapeHtml(s)}</li>`)
    .join("");

  const redirectHost = (() => {
    try {
      return new URL(params.redirectUri).host;
    } catch {
      return params.redirectUri;
    }
  })();

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Authorize ${params.clientName}</title>
  <style>
    * { box-sizing: border-box; }
    body { font-family: system-ui, -apple-system, sans-serif; max-width: 480px; margin: 3rem auto; padding: 1rem; line-height: 1.6; }
    h1 { font-size: 1.5rem; margin-bottom: 0.5rem; }
    .client-info { background: #f5f5f5; border-radius: 8px; padding: 1rem; margin: 1rem 0; }
    .client-info dt { font-weight: bold; }
    .client-info dd { margin: 0 0 0.5rem 0; color: #666; }
    ul.scopes { margin: 0.5rem 0; padding-left: 1.2rem; }
    form { display: flex; flex-direction: column; gap: 1rem; }
    label { font-weight: bold; }
    input[type="password"] { padding: 0.75rem; border: 1px solid #ccc; border-radius: 4px; font-size: 1rem; }
    button { padding: 0.75rem 1.5rem; background: #0066cc; color: white; border: none; border-radius: 4px; font-size: 1rem; cursor: pointer; }
    button:hover { background: #0055aa; }
    .hidden-inputs input { display: none; }
  </style>
</head>
<body>
  <h1>Authorize Access</h1>
  <p><strong>${params.ownerLabel}</strong> is requesting authorization for:</p>
  <dl class="client-info">
    <dt>Application</dt>
    <dd>${params.clientName} (${params.clientId})</dd>
    <dt>Redirect Host</dt>
    <dd>${escapeHtml(redirectHost)}</dd>
    <dt>Requested Scopes</dt>
    <dd><ul class="scopes">${scopesList}</ul></dd>
  </dl>
  <p>Enter your passphrase to approve:</p>
  <form method="POST" action="/oauth/authorize">
    <div class="hidden-inputs">
      <input type="hidden" name="client_id" value="${params.clientId}">
      <input type="hidden" name="redirect_uri" value="${params.redirectUri}">
      <input type="hidden" name="scope" value="${params.scope}">
      <input type="hidden" name="state" value="${params.state}">
      <input type="hidden" name="code_challenge" value="${params.codeChallenge}">
      <input type="hidden" name="resource" value="${params.resource}">
    </div>
    <label for="passphrase">Passphrase</label>
    <input type="password" id="passphrase" name="passphrase" autocomplete="off" required>
    <button type="submit">Authorize</button>
  </form>
</body>
</html>`;
}

function renderErrorPage(message: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Authorization Denied</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; max-width: 480px; margin: 3rem auto; padding: 1rem; text-align: center; }
    h1 { color: #cc0000; }
  </style>
</head>
<body>
  <h1>Authorization Denied</h1>
  <p>${escapeHtml(message)}</p>
</body>
</html>`;
}
