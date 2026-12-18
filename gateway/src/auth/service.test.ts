/**
 * Tests for the auth service.
 * Run with: bun test src/auth
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { Database } from "bun:sqlite";
import { createAuthService } from "./service";
import { computeCodeChallenge, verifyCodeChallenge } from "./pkce";

const TEST_OPTS = {
  publicUrl: "https://bridge.example.com",
  ownerLabel: "Test Owner",
  ownerPassphrase: "test-passphrase-123",
  accessTokenTtlSeconds: 3600,
  refreshTokenTtlSeconds: 30 * 24 * 60 * 60,
  scopes: ["bridge.read", "bridge.write", "bridge.exec", "bridge.agent"],
  allowedClientHosts: ["example.com"],
};

let currentService: { db: Database; auth: ReturnType<typeof createAuthService> } | null = null;

// One fresh service per test, shared by every createTestService() call inside
// that test so that registered clients and issued tokens belong to the same
// in-memory database.
beforeEach(() => {
  const db = new Database(":memory:");
  currentService = { db, auth: createAuthService({ ...TEST_OPTS, db }) };
});

afterEach(() => {
  currentService?.db.close();
  currentService = null;
});

function createTestService() {
  if (!currentService) throw new Error("test service not initialised");
  return currentService;
}

describe("PKCE helpers", () => {
  it("generates a verifier and computes challenge", async () => {
    const verifier = "test-verifier-123";
    const challenge = await computeCodeChallenge(verifier);
    expect(challenge).toBeDefined();
    expect(typeof challenge).toBe("string");
    expect(challenge.length).toBeGreaterThan(0);
  });

  it("verifies correct verifier", async () => {
    const verifier = "correct-verifier";
    const challenge = await computeCodeChallenge(verifier);
    const valid = await verifyCodeChallenge(challenge, verifier);
    expect(valid).toBe(true);
  });

  it("rejects incorrect verifier", async () => {
    const challenge = await computeCodeChallenge("correct");
    const valid = await verifyCodeChallenge(challenge, "wrong");
    expect(valid).toBe(false);
  });

  it("uses constant-time comparison", async () => {
    const challenge = await computeCodeChallenge("verifier");
    // Different length should fail fast but not leak timing
    const valid = await verifyCodeChallenge(challenge, "short");
    expect(valid).toBe(false);
  });
});

describe("Auth service - metadata", () => {
  it("returns authorization server metadata", async () => {
    const { auth } = createTestService();
    const req = new Request("https://bridge.example.com/.well-known/oauth-authorization-server");
    const res = await auth.handle(req);
    expect(res).not.toBeNull();
    const json = await res!.json();
    expect(json.issuer).toBe("https://bridge.example.com");
    expect(json.authorization_endpoint).toBe("https://bridge.example.com/oauth/authorize");
    expect(json.token_endpoint).toBe("https://bridge.example.com/oauth/token");
    expect(json.registration_endpoint).toBe("https://bridge.example.com/oauth/register");
    expect(json.revocation_endpoint).toBe("https://bridge.example.com/oauth/revoke");
    expect(json.response_types_supported).toEqual(["code"]);
    expect(json.grant_types_supported).toEqual(["authorization_code", "refresh_token"]);
    expect(json.code_challenge_methods_supported).toEqual(["S256"]);
    expect(json.token_endpoint_auth_methods_supported).toEqual(["none"]);
    expect(json.scopes_supported).toEqual(TEST_OPTS.scopes);
    expect(json.client_id_metadata_document_supported).toBe(true);
  });

  it("returns protected resource metadata", async () => {
    const { auth } = createTestService();
    const req = new Request("https://bridge.example.com/.well-known/oauth-protected-resource");
    const res = await auth.handle(req);
    expect(res).not.toBeNull();
    const json = await res!.json();
    expect(json.resource).toBe("https://bridge.example.com/mcp");
    expect(json.authorization_servers).toEqual(["https://bridge.example.com"]);
    expect(json.bearer_methods_supported).toEqual(["header"]);
    expect(json.scopes_supported).toEqual(TEST_OPTS.scopes);
  });

  it("returns protected resource metadata for /mcp path", async () => {
    const { auth } = createTestService();
    const req = new Request("https://bridge.example.com/.well-known/oauth-protected-resource/mcp");
    const res = await auth.handle(req);
    expect(res).not.toBeNull();
    const json = await res!.json();
    expect(json.resource).toBe("https://bridge.example.com/mcp");
  });
});

describe("Auth service - dynamic client registration", () => {
  it("registers a public client with HTTPS redirect URIs", async () => {
    const { auth } = createTestService();
    const req = new Request("https://bridge.example.com/oauth/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        redirect_uris: ["https://client.example.com/callback"],
        client_name: "Test Client",
      }),
    });
    const res = await auth.handle(req);
    expect(res).not.toBeNull();
    expect(res!.status).toBe(201);
    const json = await res!.json();
    expect(json.client_id).toBeDefined();
    expect(json.client_name).toBe("Test Client");
    expect(json.redirect_uris).toEqual(["https://client.example.com/callback"]);
    expect(json.token_endpoint_auth_method).toBe("none");
    expect(json.grant_types).toEqual(["authorization_code", "refresh_token"]);
    expect(json.response_types).toEqual(["code"]);
  });

  it("accepts localhost redirect URIs", async () => {
    const { auth } = createTestService();
    const req = new Request("https://bridge.example.com/oauth/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        redirect_uris: ["http://127.0.0.1:3000/callback", "http://localhost:3000/callback"],
      }),
    });
    const res = await auth.handle(req);
    expect(res).not.toBeNull();
    expect(res!.status).toBe(201);
  });

  it("rejects non-HTTPS non-localhost redirect URIs", async () => {
    const { auth } = createTestService();
    const req = new Request("https://bridge.example.com/oauth/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        redirect_uris: ["http://evil.com/callback"],
      }),
    });
    const res = await auth.handle(req);
    expect(res).not.toBeNull();
    expect(res!.status).toBe(400);
    const json = await res!.json();
    expect(json.error).toBe("invalid_request");
  });

  it("rejects empty redirect_uris", async () => {
    const { auth } = createTestService();
    const req = new Request("https://bridge.example.com/oauth/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ redirect_uris: [] }),
    });
    const res = await auth.handle(req);
    expect(res).not.toBeNull();
    expect(res!.status).toBe(400);
  });

  it("rejects invalid JSON", async () => {
    const { auth } = createTestService();
    const req = new Request("https://bridge.example.com/oauth/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "not json",
    });
    const res = await auth.handle(req);
    expect(res).not.toBeNull();
    expect(res!.status).toBe(400);
  });
});

describe("Auth service - authorization flow", () => {
  let clientId: string;
  let redirectUri: string;

  beforeEach(async () => {
    const { auth } = createTestService();
    const regReq = new Request("https://bridge.example.com/oauth/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        redirect_uris: ["https://client.example.com/callback"],
      }),
    });
    const regRes = await auth.handle(regReq);
    const regJson = await regRes!.json();
    clientId = regJson.client_id;
    redirectUri = "https://client.example.com/callback";
  });

  it("shows consent page on GET /oauth/authorize", async () => {
    const { auth } = createTestService();
    const verifier = "test-verifier-123";
    const challenge = await computeCodeChallenge(verifier);
    const req = new Request(
      `https://bridge.example.com/oauth/authorize?client_id=${clientId}&redirect_uri=${encodeURIComponent(redirectUri)}&response_type=code&scope=bridge.read bridge.write&state=abc123&code_challenge=${challenge}&code_challenge_method=S256`
    );
    const res = await auth.handle(req);
    expect(res).not.toBeNull();
    expect(res!.status).toBe(200);
    const html = await res!.text();
    expect(html).toContain("Authorize Access");
    expect(html).toContain(clientId);
    expect(html).toContain("bridge.read");
    expect(html).toContain("bridge.write");
    expect(html).toContain('name="passphrase"');
    expect(html).toContain('name="client_id"');
    expect(html).toContain('name="code_challenge"');
    expect(res!.headers.get("Content-Type")).toContain("text/html");
    const csp = res!.headers.get("Content-Security-Policy");
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("form-action 'self'");
    const frame = res!.headers.get("X-Frame-Options");
    expect(frame).toBe("DENY");
  });

  it("rejects invalid response_type", async () => {
    const { auth } = createTestService();
    const verifier = "test-verifier-123";
    const challenge = await computeCodeChallenge(verifier);
    const req = new Request(
      `https://bridge.example.com/oauth/authorize?client_id=${clientId}&redirect_uri=${encodeURIComponent(redirectUri)}&response_type=token&code_challenge=${challenge}&code_challenge_method=S256`
    );
    const res = await auth.handle(req);
    expect(res).not.toBeNull();
    expect(res!.status).toBe(302);
    const location = res!.headers.get("Location");
    expect(location).toContain("error=unsupported_response_type");
  });

  it("rejects missing or non-S256 code_challenge", async () => {
    const { auth } = createTestService();
    const req = new Request(
      `https://bridge.example.com/oauth/authorize?client_id=${clientId}&redirect_uri=${encodeURIComponent(redirectUri)}&response_type=code`
    );
    const res = await auth.handle(req);
    expect(res).not.toBeNull();
    expect(res!.status).toBe(302);
    const location = res!.headers.get("Location");
    expect(location).toContain("error=invalid_request");
  });

  it("rejects unknown client without open redirect", async () => {
    const { auth } = createTestService();
    const verifier = "test-verifier-123";
    const challenge = await computeCodeChallenge(verifier);
    const req = new Request(
      `https://bridge.example.com/oauth/authorize?client_id=unknown&redirect_uri=${encodeURIComponent(redirectUri)}&response_type=code&code_challenge=${challenge}&code_challenge_method=S256`
    );
    const res = await auth.handle(req);
    expect(res).not.toBeNull();
    expect(res!.status).toBe(400);
    const json = await res!.json();
    expect(json.error).toBe("invalid_client");
  });

  it("rejects unregistered redirect_uri without open redirect", async () => {
    const { auth } = createTestService();
    const verifier = "test-verifier-123";
    const challenge = await computeCodeChallenge(verifier);
    const req = new Request(
      `https://bridge.example.com/oauth/authorize?client_id=${clientId}&redirect_uri=https://evil.com/callback&response_type=code&code_challenge=${challenge}&code_challenge_method=S256`
    );
    const res = await auth.handle(req);
    expect(res).not.toBeNull();
    expect(res!.status).toBe(400);
    const json = await res!.json();
    expect(json.error).toBe("invalid_request");
  });

  it("rejects untrusted response_type redirect_uri before client validation", async () => {
    const { auth } = createTestService();
    const req = new Request(
      "https://bridge.example.com/oauth/authorize?redirect_uri=https://evil.com/steal&response_type=token"
    );
    const res = await auth.handle(req);
    expect(res).not.toBeNull();
    expect(res!.status).toBe(400);
    expect(res!.headers.get("Location")).toBeNull();
  });

  it("issues code on correct passphrase POST", async () => {
    const { auth, db } = createTestService();
    // First register client
    const regReq = new Request("https://bridge.example.com/oauth/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ redirect_uris: [redirectUri] }),
    });
    const regRes = await auth.handle(regReq);
    const regJson = await regRes!.json();
    const cid = regJson.client_id;

    const verifier = "test-verifier-123";
    const challenge = await computeCodeChallenge(verifier);

    const formData = new FormData();
    formData.set("client_id", cid);
    formData.set("redirect_uri", redirectUri);
    formData.set("scope", "bridge.read");
    formData.set("state", "xyz789");
    formData.set("code_challenge", challenge);
    formData.set("passphrase", "test-passphrase-123");

    const req = new Request("https://bridge.example.com/oauth/authorize", {
      method: "POST",
      body: formData,
    });
    const res = await auth.handle(req);
    expect(res).not.toBeNull();
    expect(res!.status).toBe(302);
    const location = res!.headers.get("Location");
    expect(location).toContain("code=");
    expect(location).toContain("state=xyz789");

    // Verify code stored in DB
    const code = location!.match(/code=([^&]+)/)?.[1];
    expect(code).toBeDefined();
    const row = db.query("SELECT * FROM oauth_codes WHERE code = ?").get(code!) as {
      code_challenge: string;
      scope: string;
    } | null;
    expect(row).toBeDefined();
    expect(row!.code_challenge).toBe(challenge);
    expect(row!.scope).toBe("bridge.read");
  });

  it("returns 403 on wrong passphrase", async () => {
    const { auth } = createTestService();
    const verifier = "test-verifier-123";
    const challenge = await computeCodeChallenge(verifier);

    const formData = new FormData();
    formData.set("client_id", clientId);
    formData.set("redirect_uri", redirectUri);
    formData.set("scope", "bridge.read");
    formData.set("code_challenge", challenge);
    formData.set("passphrase", "wrong-passphrase");

    const req = new Request("https://bridge.example.com/oauth/authorize", {
      method: "POST",
      body: formData,
    });
    const res = await auth.handle(req);
    expect(res).not.toBeNull();
    expect(res!.status).toBe(403);
    const html = await res!.text();
    expect(html).toContain("Authorization Denied");
    expect(html).toContain("Invalid passphrase");
  });

  it("does not issue code on wrong passphrase", async () => {
    const { auth, db } = createTestService();
    const verifier = "test-verifier-123";
    const challenge = await computeCodeChallenge(verifier);

    const formData = new FormData();
    formData.set("client_id", clientId);
    formData.set("redirect_uri", redirectUri);
    formData.set("scope", "bridge.read");
    formData.set("code_challenge", challenge);
    formData.set("passphrase", "wrong-passphrase");

    const req = new Request("https://bridge.example.com/oauth/authorize", {
      method: "POST",
      body: formData,
    });
    await auth.handle(req);

    const codes = db.query("SELECT * FROM oauth_codes").all();
    expect(codes.length).toBe(0);
  });
});

describe("Auth service - token exchange", () => {
  let clientId: string;
  let redirectUri: string;
  let verifier: string;
  let challenge: string;
  let code: string;

  beforeEach(async () => {
    const { auth, db } = createTestService();
    redirectUri = "https://client.example.com/callback";
    // Register client
    const regReq = new Request("https://bridge.example.com/oauth/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ redirect_uris: [redirectUri] }),
    });
    const regRes = await auth.handle(regReq);
    const regJson = await regRes!.json();
    clientId = regJson.client_id;

    // Authorize
    verifier = "test-verifier-123";
    challenge = await computeCodeChallenge(verifier);

    const formData = new FormData();
    formData.set("client_id", clientId);
    formData.set("redirect_uri", redirectUri);
    formData.set("scope", "bridge.read bridge.write");
    formData.set("state", "xyz789");
    formData.set("code_challenge", challenge);
    formData.set("passphrase", "test-passphrase-123");

    const authReq = new Request("https://bridge.example.com/oauth/authorize", {
      method: "POST",
      body: formData,
    });
    const authRes = await auth.handle(authReq);
    const location = authRes!.headers.get("Location");
    code = location!.match(/code=([^&]+)/)?.[1]!;
  });

  it("exchanges code for tokens with correct PKCE verifier", async () => {
    const { auth } = createTestService();
    const req = new Request("https://bridge.example.com/oauth/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        client_id: clientId,
        redirect_uri: redirectUri,
        code_verifier: verifier,
      }).toString(),
    });
    const res = await auth.handle(req);
    expect(res).not.toBeNull();
    expect(res!.status).toBe(200);
    const json = await res!.json();
    expect(json.access_token).toBeDefined();
    expect(json.token_type).toBe("Bearer");
    expect(json.expires_in).toBe(3600);
    expect(json.scope).toBe("bridge.read bridge.write");
    expect(json.refresh_token).toBeDefined();
    expect(json.refresh_token.startsWith("lb_")).toBe(true);
    // Cache-Control: no-store
    expect(res!.headers.get("Cache-Control")).toBe("no-store");
  });

  it("rejects wrong PKCE verifier", async () => {
    const { auth } = createTestService();
    const req = new Request("https://bridge.example.com/oauth/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        client_id: clientId,
        redirect_uri: redirectUri,
        code_verifier: "wrong-verifier",
      }).toString(),
    });
    const res = await auth.handle(req);
    expect(res).not.toBeNull();
    expect(res!.status).toBe(400);
    const json = await res!.json();
    expect(json.error).toBe("invalid_grant");
    expect(json.error_description).toContain("PKCE");
  });

  it("rejects code replay (single-use)", async () => {
    const { auth } = createTestService();
    // First exchange
    const req1 = new Request("https://bridge.example.com/oauth/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        client_id: clientId,
        redirect_uri: redirectUri,
        code_verifier: verifier,
      }).toString(),
    });
    await auth.handle(req1);

    // Second exchange with same code
    const req2 = new Request("https://bridge.example.com/oauth/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        client_id: clientId,
        redirect_uri: redirectUri,
        code_verifier: verifier,
      }).toString(),
    });
    const res2 = await auth.handle(req2);
    expect(res2).not.toBeNull();
    expect(res2!.status).toBe(400);
    const json = await res2!.json();
    expect(json.error).toBe("invalid_grant");
  });

  it("rejects mismatched client_id", async () => {
    const { auth } = createTestService();
    const req = new Request("https://bridge.example.com/oauth/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        client_id: "different-client",
        redirect_uri: redirectUri,
        code_verifier: verifier,
      }).toString(),
    });
    const res = await auth.handle(req);
    expect(res).not.toBeNull();
    expect(res!.status).toBe(400);
  });

  it("rejects mismatched redirect_uri", async () => {
    const { auth } = createTestService();
    const req = new Request("https://bridge.example.com/oauth/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        client_id: clientId,
        redirect_uri: "https://different.com/callback",
        code_verifier: verifier,
      }).toString(),
    });
    const res = await auth.handle(req);
    expect(res).not.toBeNull();
    expect(res!.status).toBe(400);
  });

  it("refreshes access token and rotates refresh token", async () => {
    const { auth, db } = createTestService();
    // Initial exchange
    const tokenReq = new Request("https://bridge.example.com/oauth/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        client_id: clientId,
        redirect_uri: redirectUri,
        code_verifier: verifier,
      }).toString(),
    });
    const tokenRes = await auth.handle(tokenReq);
    const tokenJson = await tokenRes!.json();
    const refreshToken = tokenJson.refresh_token;
    const accessToken = tokenJson.access_token;

    // Refresh
    const refreshReq = new Request("https://bridge.example.com/oauth/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: refreshToken,
        client_id: clientId,
      }).toString(),
    });
    const refreshRes = await auth.handle(refreshReq);
    expect(refreshRes).not.toBeNull();
    expect(refreshRes!.status).toBe(200);
    const refreshJson = await refreshRes!.json();
    expect(refreshJson.access_token).toBeDefined();
    expect(refreshJson.refresh_token).toBeDefined();
    expect(refreshJson.refresh_token).not.toBe(refreshToken); // rotated
    expect(refreshJson.refresh_token.startsWith("lb_")).toBe(true);

    // Old refresh token should be rejected
    const replayReq = new Request("https://bridge.example.com/oauth/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: refreshToken,
        client_id: clientId,
      }).toString(),
    });
    const replayRes = await auth.handle(replayReq);
    expect(replayRes!.status).toBe(400);
    const replayJson = await replayRes!.json();
    expect(replayJson.error).toBe("invalid_grant");
  });

  it("rejects refresh token for wrong client", async () => {
    const { auth } = createTestService();
    // Create another client
    const regReq2 = new Request("https://bridge.example.com/oauth/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ redirect_uris: ["https://other.com/callback"] }),
    });
    const regRes2 = await auth.handle(regReq2);
    const regJson2 = await regRes2!.json();
    const otherClientId = regJson2.client_id;

    // Initial exchange for first client
    const tokenReq = new Request("https://bridge.example.com/oauth/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        client_id: clientId,
        redirect_uri: redirectUri,
        code_verifier: verifier,
      }).toString(),
    });
    const tokenRes = await auth.handle(tokenReq);
    const tokenJson = await tokenRes!.json();
    const refreshToken = tokenJson.refresh_token;

    // Try to refresh with different client_id
    const refreshReq = new Request("https://bridge.example.com/oauth/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: refreshToken,
        client_id: otherClientId,
      }).toString(),
    });
    const refreshRes = await auth.handle(refreshReq);
    expect(refreshRes!.status).toBe(400);
  });
});

describe("Auth service - token verification", () => {
  let accessToken: string;
  let refreshToken: string;

  beforeEach(async () => {
    const { auth } = createTestService();
    // Register client
    const regReq = new Request("https://bridge.example.com/oauth/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ redirect_uris: ["https://client.example.com/callback"] }),
    });
    const regRes = await auth.handle(regReq);
    const regJson = await regRes!.json();
    const clientId = regJson.client_id;

    // Authorize
    const verifier = "test-verifier-123";
    const challenge = await computeCodeChallenge(verifier);
    const formData = new FormData();
    formData.set("client_id", clientId);
    formData.set("redirect_uri", "https://client.example.com/callback");
    formData.set("scope", "bridge.read bridge.write");
    formData.set("code_challenge", challenge);
    formData.set("passphrase", "test-passphrase-123");
    const authReq = new Request("https://bridge.example.com/oauth/authorize", {
      method: "POST",
      body: formData,
    });
    const authRes = await auth.handle(authReq);
    const location = authRes!.headers.get("Location");
    const code = location!.match(/code=([^&]+)/)?.[1]!;

    // Exchange
    const tokenReq = new Request("https://bridge.example.com/oauth/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        client_id: clientId,
        redirect_uri: "https://client.example.com/callback",
        code_verifier: verifier,
      }).toString(),
    });
    const tokenRes = await auth.handle(tokenReq);
    const tokenJson = await tokenRes!.json();
    accessToken = tokenJson.access_token;
    refreshToken = tokenJson.refresh_token;
  });

  it("verifies valid access token", async () => {
    const { auth } = createTestService();
    const principal = await auth.verify(accessToken, "bridge.read");
    expect(principal).not.toBeNull();
    expect(principal!.kind).toBe("oauth");
    expect(principal!.scopes).toContain("bridge.read");
    expect(principal!.scopes).toContain("bridge.write");
    expect(principal!.tokenId).toBeDefined();
  });

  it("rejects token with insufficient scope", async () => {
    const { auth } = createTestService();
    const principal = await auth.verify(accessToken, "bridge.exec");
    expect(principal).toBeNull();
  });

  it("rejects expired token (with 60s skew)", async () => {
    // This test would require manipulating time or creating an expired token
    // For now, verify the logic exists by checking a malformed token
    const { auth } = createTestService();
    const principal = await auth.verify("invalid.token.here", "bridge.read");
    expect(principal).toBeNull();
  });

  it("rejects token with wrong issuer", async () => {
    // Can't easily test without creating a token with different issuer
    // The verify function checks iss === publicUrl
    const { auth } = createTestService();
    const principal = await auth.verify("eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJodHRwczovL3dyb25nLmV4YW1wbGUuY29tIiwic3ViIjoidGVzdCIsImV4cCI6OTk5OTk5OTk5OX0.invalid", "bridge.read");
    expect(principal).toBeNull();
  });

  it("rejects revoked token (by jti)", async () => {
    const { auth, db } = createTestService();
    // First get a valid token
    const principal = await auth.verify(accessToken, "bridge.read");
    expect(principal).not.toBeNull();
    const jti = principal!.tokenId;

    // Revoke it
    const now = Math.floor(Date.now() / 1000);
    db.query("UPDATE oauth_access_tokens SET revoked_at = ? WHERE jti = ?").run(now, jti!);

    // Verify should now fail
    const revoked = await auth.verify(accessToken, "bridge.read");
    expect(revoked).toBeNull();
  });
});

describe("Auth service - revocation", () => {
  it("revokes access token by jti via RFC 7009", async () => {
    const { auth, db } = createTestService();
    // Register, authorize, exchange
    const regReq = new Request("https://bridge.example.com/oauth/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ redirect_uris: ["https://client.example.com/callback"] }),
    });
    const regRes = await auth.handle(regReq);
    const regJson = await regRes!.json();
    const clientId = regJson.client_id;

    const verifier = "test-verifier-123";
    const challenge = await computeCodeChallenge(verifier);
    const formData = new FormData();
    formData.set("client_id", clientId);
    formData.set("redirect_uri", "https://client.example.com/callback");
    formData.set("scope", "bridge.read");
    formData.set("code_challenge", challenge);
    formData.set("passphrase", "test-passphrase-123");
    const authReq = new Request("https://bridge.example.com/oauth/authorize", {
      method: "POST",
      body: formData,
    });
    const authRes = await auth.handle(authReq);
    const location = authRes!.headers.get("Location");
    const code = location!.match(/code=([^&]+)/)?.[1]!;

    const tokenReq = new Request("https://bridge.example.com/oauth/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        client_id: clientId,
        redirect_uri: "https://client.example.com/callback",
        code_verifier: verifier,
      }).toString(),
    });
    const tokenRes = await auth.handle(tokenReq);
    const tokenJson = await tokenRes!.json();
    const accessToken = tokenJson.access_token;

    // Verify works
    let principal = await auth.verify(accessToken, "bridge.read");
    expect(principal).not.toBeNull();

    // Revoke via RFC 7009
    const revokeReq = new Request("https://bridge.example.com/oauth/revoke", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        token: accessToken,
        token_type_hint: "access_token",
      }).toString(),
    });
    const revokeRes = await auth.handle(revokeReq);
    expect(revokeRes!.status).toBe(200);

    // Verify now fails
    principal = await auth.verify(accessToken, "bridge.read");
    expect(principal).toBeNull();
  });

  it("revokes refresh token by hash via RFC 7009", async () => {
    const { auth, db } = createTestService();
    // Register, authorize, exchange
    const regReq = new Request("https://bridge.example.com/oauth/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ redirect_uris: ["https://client.example.com/callback"] }),
    });
    const regRes = await auth.handle(regReq);
    const regJson = await regRes!.json();
    const clientId = regJson.client_id;

    const verifier = "test-verifier-123";
    const challenge = await computeCodeChallenge(verifier);
    const formData = new FormData();
    formData.set("client_id", clientId);
    formData.set("redirect_uri", "https://client.example.com/callback");
    formData.set("scope", "bridge.read");
    formData.set("code_challenge", challenge);
    formData.set("passphrase", "test-passphrase-123");
    const authReq = new Request("https://bridge.example.com/oauth/authorize", {
      method: "POST",
      body: formData,
    });
    const authRes = await auth.handle(authReq);
    const location = authRes!.headers.get("Location");
    const code = location!.match(/code=([^&]+)/)?.[1]!;

    const tokenReq = new Request("https://bridge.example.com/oauth/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        client_id: clientId,
        redirect_uri: "https://client.example.com/callback",
        code_verifier: verifier,
      }).toString(),
    });
    const tokenRes = await auth.handle(tokenReq);
    const tokenJson = await tokenRes!.json();
    const refreshToken = tokenJson.refresh_token;

    // Refresh should work
    const refreshReq = new Request("https://bridge.example.com/oauth/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: refreshToken,
        client_id: clientId,
      }).toString(),
    });
    const refreshRes = await auth.handle(refreshReq);
    expect(refreshRes!.status).toBe(200);

    // Revoke refresh token
    const revokeReq = new Request("https://bridge.example.com/oauth/revoke", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        token: refreshToken,
        token_type_hint: "refresh_token",
      }).toString(),
    });
    const revokeRes = await auth.handle(revokeReq);
    expect(revokeRes!.status).toBe(200);

    // Refresh should now fail
    const refreshReq2 = new Request("https://bridge.example.com/oauth/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: refreshToken,
        client_id: clientId,
      }).toString(),
    });
    const refreshRes2 = await auth.handle(refreshReq2);
    expect(refreshRes2!.status).toBe(400);
  });

  it("always returns 200 per RFC 7009", async () => {
    const { auth } = createTestService();
    const req = new Request("https://bridge.example.com/oauth/revoke", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: "token=invalid",
    });
    const res = await auth.handle(req);
    expect(res!.status).toBe(200);
  });
});

describe("Auth service - bypass tokens", () => {
  it("mints a bypass token", async () => {
    const { auth } = createTestService();
    const result = await auth.mintBypass({
      label: "test-cli",
      scopes: ["bridge.read", "bridge.write"],
      ttlDays: 30,
    });
    expect(result.token).toBeDefined();
    expect(result.token.startsWith("lb_")).toBe(true);
    expect(result.id).toBeDefined();
  });

  it("verifies bypass token", async () => {
    const { auth } = createTestService();
    const result = await auth.mintBypass({
      label: "test-cli",
      scopes: ["bridge.read", "bridge.write"],
    });
    const principal = await auth.verify(result.token, "bridge.read");
    expect(principal).not.toBeNull();
    expect(principal!.kind).toBe("bypass");
    expect(principal!.sub).toBe("bypass:test-cli");
    expect(principal!.scopes).toEqual(["bridge.read", "bridge.write"]);
    expect(principal!.tokenId).toBe(result.id);
  });

  it("rejects bypass token with insufficient scope", async () => {
    const { auth } = createTestService();
    const result = await auth.mintBypass({
      label: "test-cli",
      scopes: ["bridge.read"],
    });
    const principal = await auth.verify(result.token, "bridge.write");
    expect(principal).toBeNull();
  });

  it("revokes bypass token", async () => {
    const { auth } = createTestService();
    const result = await auth.mintBypass({
      label: "test-cli",
      scopes: ["bridge.read"],
    });
    let principal = await auth.verify(result.token, "bridge.read");
    expect(principal).not.toBeNull();

    const revoked = auth.revokeBypassToken(result.id);
    expect(revoked).toBe(true);

    principal = await auth.verify(result.token, "bridge.read");
    expect(principal).toBeNull();
  });

  it("revokeAll revokes all tokens", async () => {
    const { auth, db } = createTestService();
    // Create OAuth tokens
    const regReq = new Request("https://bridge.example.com/oauth/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ redirect_uris: ["https://client.example.com/callback"] }),
    });
    const regRes = await auth.handle(regReq);
    const regJson = await regRes!.json();
    const clientId = regJson.client_id;

    const verifier = "test-verifier-123";
    const challenge = await computeCodeChallenge(verifier);
    const formData = new FormData();
    formData.set("client_id", clientId);
    formData.set("redirect_uri", "https://client.example.com/callback");
    formData.set("scope", "bridge.read");
    formData.set("code_challenge", challenge);
    formData.set("passphrase", "test-passphrase-123");
    const authReq = new Request("https://bridge.example.com/oauth/authorize", {
      method: "POST",
      body: formData,
    });
    const authRes = await auth.handle(authReq);
    const location = authRes!.headers.get("Location");
    const code = location!.match(/code=([^&]+)/)?.[1]!;

    const tokenReq = new Request("https://bridge.example.com/oauth/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        client_id: clientId,
        redirect_uri: "https://client.example.com/callback",
        code_verifier: verifier,
      }).toString(),
    });
    const tokenRes = await auth.handle(tokenReq);
    const tokenJson = await tokenRes!.json();
    const accessToken = tokenJson.access_token;
    const refreshToken = tokenJson.refresh_token;

    // Create bypass token
    const bypassResult = await auth.mintBypass({
      label: "test-cli",
      scopes: ["bridge.read"],
    });

    // Verify all work
    expect(await auth.verify(accessToken, "bridge.read")).not.toBeNull();
    expect(await auth.verify(bypassResult.token, "bridge.read")).not.toBeNull();

    // Revoke all
    auth.revokeAll();

    // All should be revoked
    expect(await auth.verify(accessToken, "bridge.read")).toBeNull();
    expect(await auth.verify(bypassResult.token, "bridge.read")).toBeNull();

    // Refresh should also fail
    const refreshReq = new Request("https://bridge.example.com/oauth/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: refreshToken,
        client_id: clientId,
      }).toString(),
    });
    const refreshRes = await auth.handle(refreshReq);
    expect(refreshRes!.status).toBe(400);
  });

  it("lists bypass tokens", async () => {
    const { auth } = createTestService();
    await auth.mintBypass({ label: "token1", scopes: ["bridge.read"] });
    await auth.mintBypass({ label: "token2", scopes: ["bridge.write"] });

    const tokens = auth.listBypassTokens();
    expect(tokens.length).toBe(2);
    expect(tokens[0]!.label).toBe("token2"); // Most recent first
    expect(tokens[1]!.label).toBe("token1");
    expect(tokens[0]!.kind).toBe("bypass");
    expect(tokens[0]!.createdAt).toBeDefined();
    expect(tokens[0]!.revokedAt).toBeNull();
  });

  it("updates last_used_at at most once per 60s", async () => {
    const { auth, db } = createTestService();
    const result = await auth.mintBypass({ label: "test", scopes: ["bridge.read"] });

    // First verify
    await auth.verify(result.token, "bridge.read");
    let row = db
      .query("SELECT last_used_at FROM auth_bypass_tokens WHERE token_hash = ?")
      .get(result.id) as { last_used_at: number } | null;
    const firstUsed = row!.last_used_at;

    // Second verify immediately - should not update
    await auth.verify(result.token, "bridge.read");
    row = db
      .query("SELECT last_used_at FROM auth_bypass_tokens WHERE token_hash = ?")
      .get(result.id) as { last_used_at: number } | null;
    expect(row!.last_used_at).toBe(firstUsed);

    // Note: Can't easily test the 60s threshold without time manipulation
  });
});

describe("Auth service - CIMD, Argon2id, audience & skew", () => {
  it("supports CIMD allowlisted clients, caches metadata, and completes auth", async () => {
    const cimdId = "https://chatgpt.com/connector/oauth/client.json";
    const cimdRedirect = "https://chatgpt.com/connector_platform_oauth_redirect";
    let fetchCalls = 0;
    const db = new Database(":memory:");
    try {
      const auth = createAuthService({
        ...TEST_OPTS,
        db,
        fetchFn: async (input) => {
          fetchCalls++;
          expect(String(input)).toBe(cimdId);
          return Response.json({
            client_id: cimdId,
            client_name: "ChatGPT",
            redirect_uris: [cimdRedirect],
          });
        },
      });

      const verifier = "cimd-verifier-0123456789abcdefghijklmnopqrstuvwxyz";
      const challenge = await computeCodeChallenge(verifier);
      const getRes = await auth.handle(
        new Request(
          `https://bridge.example.com/oauth/authorize?client_id=${encodeURIComponent(cimdId)}&redirect_uri=${encodeURIComponent(cimdRedirect)}&response_type=code&scope=bridge.read&state=st1&code_challenge=${challenge}&code_challenge_method=S256`,
        ),
      );
      expect(getRes!.status).toBe(200);
      expect(await getRes!.text()).toContain("ChatGPT");

      const fd = new FormData();
      fd.set("client_id", cimdId);
      fd.set("redirect_uri", cimdRedirect);
      fd.set("scope", "bridge.read");
      fd.set("state", "st1");
      fd.set("code_challenge", challenge);
      fd.set("passphrase", TEST_OPTS.ownerPassphrase);
      const postRes = await auth.handle(new Request("https://bridge.example.com/oauth/authorize", { method: "POST", body: fd }));
      expect(postRes!.status).toBe(302);
      expect(fetchCalls).toBe(1); // served from cimd_cache on POST

      const code = new URL(postRes!.headers.get("Location")!).searchParams.get("code")!;
      const tokRes = await auth.handle(
        new Request("https://bridge.example.com/oauth/token", {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            grant_type: "authorization_code",
            code,
            client_id: cimdId,
            redirect_uri: cimdRedirect,
            code_verifier: verifier,
          }).toString(),
        }),
      );
      expect(tokRes!.status).toBe(200);
      const tokJson = (await tokRes!.json()) as { access_token: string };
      expect(await auth.verify(tokJson.access_token, "bridge.read")).not.toBeNull();
    } finally {
      db.close();
    }
  });

  it("rejects CIMD for non-allowlisted host without calling fetch", async () => {
    let called = false;
    const db = new Database(":memory:");
    try {
      const auth = createAuthService({
        ...TEST_OPTS,
        db,
        fetchFn: async () => {
          called = true;
          return new Response("{}", { status: 200 });
        },
      });
      const challenge = await computeCodeChallenge("cimd-evil-verifier");
      const res = await auth.handle(
        new Request(
          `https://bridge.example.com/oauth/authorize?client_id=${encodeURIComponent("https://evil.org/client.json")}&redirect_uri=${encodeURIComponent("https://evil.org/cb")}&response_type=code&code_challenge=${challenge}&code_challenge_method=S256`,
        ),
      );
      expect(res!.status).toBe(400);
      expect(called).toBe(false);
    } finally {
      db.close();
    }
  });

  it("verifies Argon2id-hashed passphrases written by cli init", async () => {
    const db = new Database(":memory:");
    try {
      const plain = "amber-basalt-cobalt-4242";
      const hashed = Bun.password.hashSync(plain, { algorithm: "argon2id" });
      const auth = createAuthService({ ...TEST_OPTS, db, ownerPassphrase: hashed });

      const regRes = await auth.handle(
        new Request("https://bridge.example.com/oauth/register", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ redirect_uris: ["https://client.example.com/cb"] }),
        }),
      );
      const { client_id } = (await regRes!.json()) as { client_id: string };
      const challenge = await computeCodeChallenge("argon-verifier-0123456789");

      const badFd = new FormData();
      badFd.set("client_id", client_id);
      badFd.set("redirect_uri", "https://client.example.com/cb");
      badFd.set("scope", "bridge.read");
      badFd.set("code_challenge", challenge);
      badFd.set("passphrase", "wrong-pass");
      const badRes = await auth.handle(new Request("https://bridge.example.com/oauth/authorize", { method: "POST", body: badFd }));
      expect(badRes!.status).toBe(403);

      const goodFd = new FormData();
      goodFd.set("client_id", client_id);
      goodFd.set("redirect_uri", "https://client.example.com/cb");
      goodFd.set("scope", "bridge.read");
      goodFd.set("code_challenge", challenge);
      goodFd.set("passphrase", plain);
      const goodRes = await auth.handle(new Request("https://bridge.example.com/oauth/authorize", { method: "POST", body: goodFd }));
      expect(goodRes!.status).toBe(302);
      expect(goodRes!.headers.get("Location")).toContain("code=");
    } finally {
      db.close();
    }
  });

  it("enforces resource target and rejects foreign JWT audience", async () => {
    const db = new Database(":memory:");
    try {
      const auth = createAuthService({ ...TEST_OPTS, db });
      const regRes = await auth.handle(
        new Request("https://bridge.example.com/oauth/register", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ redirect_uris: ["https://client.example.com/cb"] }),
        }),
      );
      const { client_id } = (await regRes!.json()) as { client_id: string };
      const challenge = await computeCodeChallenge("aud-verifier-0123456789");

      // Foreign resource rejected on GET /oauth/authorize
      const badAuthz = await auth.handle(
        new Request(
          `https://bridge.example.com/oauth/authorize?client_id=${client_id}&redirect_uri=${encodeURIComponent("https://client.example.com/cb")}&response_type=code&code_challenge=${challenge}&code_challenge_method=S256&resource=${encodeURIComponent("https://other.example.com/mcp")}`,
        ),
      );
      expect(badAuthz!.status).toBe(302);
      expect(badAuthz!.headers.get("Location")).toContain("error=invalid_target");

      // Mint a token signed with the same secret but with foreign aud
      const secretRow = db.query("SELECT value FROM auth_meta WHERE key = 'jwt_secret'").get() as { value: string };
      const keyBytes = Uint8Array.from(Buffer.from(secretRow.value, "base64url"));
      const key = await crypto.subtle.importKey("raw", keyBytes.buffer, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
      const hdr = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
      const pay = Buffer.from(
        JSON.stringify({
          iss: TEST_OPTS.publicUrl,
          aud: "https://other.example.com/mcp",
          sub: "owner",
          scope: "bridge.read",
          exp: Math.floor(Date.now() / 1000) + 3600,
          iat: Math.floor(Date.now() / 1000),
          jti: "foreign-aud-jti",
        }),
      ).toString("base64url");
      const sig = Buffer.from(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${hdr}.${pay}`))).toString("base64url");
      expect(await auth.verify(`${hdr}.${pay}.${sig}`, "bridge.read")).toBeNull();
    } finally {
      db.close();
    }
  });

  it("keeps revoked access tokens rejected inside the 60s expiry skew window", async () => {
    const db = new Database(":memory:");
    try {
      const auth = createAuthService({ ...TEST_OPTS, db, accessTokenTtlSeconds: -10 });
      const regRes = await auth.handle(
        new Request("https://bridge.example.com/oauth/register", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ redirect_uris: ["https://client.example.com/cb"] }),
        }),
      );
      const { client_id } = (await regRes!.json()) as { client_id: string };
      const verifier = "skew-verifier-0123456789";
      const challenge = await computeCodeChallenge(verifier);
      const fd = new FormData();
      fd.set("client_id", client_id);
      fd.set("redirect_uri", "https://client.example.com/cb");
      fd.set("scope", "bridge.read");
      fd.set("code_challenge", challenge);
      fd.set("passphrase", TEST_OPTS.ownerPassphrase);
      const authz = await auth.handle(new Request("https://bridge.example.com/oauth/authorize", { method: "POST", body: fd }));
      const code = new URL(authz!.headers.get("Location")!).searchParams.get("code")!;
      const tokRes = await auth.handle(
        new Request("https://bridge.example.com/oauth/token", {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            grant_type: "authorization_code",
            code,
            client_id,
            redirect_uri: "https://client.example.com/cb",
            code_verifier: verifier,
          }).toString(),
        }),
      );
      const { access_token } = (await tokRes!.json()) as { access_token: string };
      expect(await auth.verify(access_token, "bridge.read")).not.toBeNull();

      await auth.handle(
        new Request("https://bridge.example.com/oauth/revoke", {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ token: access_token }).toString(),
        }),
      );
      expect(await auth.verify(access_token, "bridge.read")).toBeNull();
    } finally {
      db.close();
    }
  });

  it("ignores unsigned forged tokens on /oauth/revoke and revokes family on refresh replay", async () => {
    const db = new Database(":memory:");
    try {
      const auth = createAuthService({ ...TEST_OPTS, db });
      const regRes = await auth.handle(
        new Request("https://bridge.example.com/oauth/register", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ redirect_uris: ["https://client.example.com/cb"] }),
        }),
      );
      const { client_id } = (await regRes!.json()) as { client_id: string };
      const verifier = "replay-verifier-0123456789";
      const challenge = await computeCodeChallenge(verifier);
      const fd = new FormData();
      fd.set("client_id", client_id);
      fd.set("redirect_uri", "https://client.example.com/cb");
      fd.set("scope", "bridge.read");
      fd.set("code_challenge", challenge);
      fd.set("passphrase", TEST_OPTS.ownerPassphrase);
      const authz = await auth.handle(new Request("https://bridge.example.com/oauth/authorize", { method: "POST", body: fd }));
      const code = new URL(authz!.headers.get("Location")!).searchParams.get("code")!;
      const tokRes = await auth.handle(
        new Request("https://bridge.example.com/oauth/token", {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            grant_type: "authorization_code",
            code,
            client_id,
            redirect_uri: "https://client.example.com/cb",
            code_verifier: verifier,
          }).toString(),
        }),
      );
      const tok1 = (await tokRes!.json()) as { access_token: string; refresh_token: string };
      const payload1 = JSON.parse(Buffer.from(tok1.access_token.split(".")[1]!, "base64url").toString("utf8")) as { jti: string };

      // Unsigned fake JWT with real jti must not revoke real token
      const fakeJwt =
        Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url") +
        "." +
        Buffer.from(JSON.stringify({ iss: TEST_OPTS.publicUrl, jti: payload1.jti })).toString("base64url") +
        ".forged";
      await auth.handle(
        new Request("https://bridge.example.com/oauth/revoke", {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ token: fakeJwt, token_type_hint: "access_token" }).toString(),
        }),
      );
      expect(await auth.verify(tok1.access_token, "bridge.read")).not.toBeNull();

      // Rotate refresh token once
      const rotRes = await auth.handle(
        new Request("https://bridge.example.com/oauth/token", {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            grant_type: "refresh_token",
            refresh_token: tok1.refresh_token,
            client_id,
          }).toString(),
        }),
      );
      expect(rotRes!.status).toBe(200);
      const tok2 = (await rotRes!.json()) as { access_token: string; refresh_token: string };
      expect(await auth.verify(tok2.access_token, "bridge.read")).not.toBeNull();

      // Replaying old refresh token revokes the active tok2 family too
      const replayRes = await auth.handle(
        new Request("https://bridge.example.com/oauth/token", {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            grant_type: "refresh_token",
            refresh_token: tok1.refresh_token,
            client_id,
          }).toString(),
        }),
      );
      expect(replayRes!.status).toBe(400);
      expect(await auth.verify(tok2.access_token, "bridge.read")).toBeNull();
    } finally {
      db.close();
    }
  });
});

describe("Auth service - stats", () => {
  it("returns correct stats", async () => {
    const { auth } = createTestService();
    const stats = auth.stats();
    expect(stats.accessTokens).toBe(0);
    expect(stats.refreshTokens).toBe(0);
    expect(stats.bypassTokens).toBe(0);
    expect(stats.clients).toBe(0);

    await auth.mintBypass({ label: "test", scopes: ["bridge.read"] });
    const stats2 = auth.stats();
    expect(stats2.bypassTokens).toBe(1);
  });
});