/**
 * PKCE (RFC 7636) helpers for S256 code challenge method and base64url utilities.
 * Only S256 is supported per the contract.
 */

const encoder = new TextEncoder();

/** Base64URL encode without padding. */
export function base64urlEncode(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64url");
}

/** Base64URL decode into bytes. */
export function base64urlDecode(str: string): Uint8Array {
  return new Uint8Array(Buffer.from(str, "base64url"));
}

/**
 * Generate a cryptographically random code verifier (43-128 chars per RFC 7636).
 * Uses 32 random bytes = 43 base64url chars.
 */
export function generateCodeVerifier(): string {
  return base64urlEncode(crypto.getRandomValues(new Uint8Array(32)));
}

/** Compute the S256 code challenge from a verifier: base64url(sha256(verifier)). */
export async function computeCodeChallenge(verifier: string): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", encoder.encode(verifier));
  return base64urlEncode(new Uint8Array(hash));
}

/** Verify a code challenge against a verifier using constant-time comparison. */
export async function verifyCodeChallenge(challenge: string, verifier: string): Promise<boolean> {
  const computed = await computeCodeChallenge(verifier);
  if (computed.length !== challenge.length) return false;
  return crypto.timingSafeEqual(encoder.encode(computed), encoder.encode(challenge));
}
