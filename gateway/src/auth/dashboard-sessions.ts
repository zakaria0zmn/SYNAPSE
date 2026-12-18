import type { Database } from "bun:sqlite";
import { createHmac, randomBytes } from "node:crypto";

export const DASHBOARD_SESSION_TTL_SECONDS = 7 * 24 * 60 * 60;

export function initDashboardSessions(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS dashboard_sessions (
      token_hash TEXT PRIMARY KEY,
      expires_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_dashboard_sessions_expiry ON dashboard_sessions(expires_at);
  `);
}

export function clearDashboardSessions(db: Database): void {
  db.run("DELETE FROM dashboard_sessions");
}

export function createDashboardSessions(db: Database, ownerPassphrase: string) {
  initDashboardSessions(db);
  // The keyed hash also invalidates existing cookies when the configured
  // passphrase changes, without ever putting the passphrase into a cookie.
  const tokenHash = (token: string) => createHmac("sha256", ownerPassphrase)
    .update("local-bridge-dashboard-v1\0").update(token).digest("hex");
  const nowSeconds = () => Math.floor(Date.now() / 1000);
  return {
    mint(): string {
      const token = randomBytes(32).toString("base64url");
      const now = nowSeconds();
      db.transaction(() => {
        db.run("DELETE FROM dashboard_sessions WHERE expires_at <= ?", [now]);
        db.run("INSERT INTO dashboard_sessions (token_hash, expires_at) VALUES (?, ?)",
          [tokenHash(token), now + DASHBOARD_SESSION_TTL_SECONDS]);
      })();
      return token;
    },
    verify(token: string | null): boolean {
      return token !== null && /^[A-Za-z0-9_-]{43}$/.test(token) &&
        db.query("SELECT 1 FROM dashboard_sessions WHERE token_hash = ? AND expires_at > ?")
          .get(tokenHash(token), nowSeconds()) !== null;
    },
    revoke(token: string | null): void {
      if (token !== null && /^[A-Za-z0-9_-]{43}$/.test(token)) {
        db.run("DELETE FROM dashboard_sessions WHERE token_hash = ?", [tokenHash(token)]);
      }
    },
  };
}
