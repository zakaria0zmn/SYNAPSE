import { Database } from "bun:sqlite";
import { mkdtempSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { migrate } from "../src/db.ts";
import type { BridgeConfig } from "../src/config.ts";
import type { AuthService, Principal } from "../src/auth/types.ts";
import { resetRateLimits } from "../src/tools/index.ts";

export function makeTempDir(prefix = "bridge-test-"): string {
  // Test files share the fixed test principals; reset the per-principal bucket
  // at each suite setup so a long full run cannot trip the production limiter.
  resetRateLimits();
  return mkdtempSync(join(tmpdir(), prefix));
}

export function makeConfig(root: string, overrides: Partial<BridgeConfig> = {}): BridgeConfig {
  const scratch = join(root, "scratch");
  const defaultCwd = join(root, "default-cwd");
  mkdirSync(scratch, { recursive: true });
  mkdirSync(defaultCwd, { recursive: true });
  return {
    publicUrl: "http://127.0.0.1:8787",
    host: "127.0.0.1",
    port: 8787,
    ownerLabel: "Test",
    ownerPassphrase: "test-passphrase",
    accessProfile: "workspace",
    defaultCwd,
    dataDir: join(root, "data"),
    workspaces: {
      scratch: { path: scratch, description: "test sandbox", allowExec: true },
      readonly: { path: scratch, readOnly: true, allowExec: false },
    },
    exec: {
      shell: "powershell",
      maxTimeoutMs: 60_000,
      defaultTimeoutMs: 30_000,
      maxConcurrent: 2,
      maxOutputBytes: 64 * 1024,
      denyPatterns: ["format-volume", "shutdown /s"],
      env: {},
    },
    agents: {},
    lab: false,
    retention: {
      enabled: false,
      jobMaxAgeDays: 30,
      jobMaxCount: 5000,
      auditMaxAgeDays: 90,
      maintenanceIntervalHours: 24,
      vacuumAfterPrune: false,
    },
    ...overrides,
  };
}

/** Owner-profile variant: no jail, optional workspace shortcuts, absolute paths allowed. */
export function makeOwnerConfig(root: string, overrides: Partial<BridgeConfig> = {}): BridgeConfig {
  return makeConfig(root, { accessProfile: "owner", ...overrides });
}

export function memoryDb(): Database {
  const db = new Database(":memory:");
  migrate(db);
  return db;
}

export const readPrincipal: Principal = { sub: "test-reader", scopes: ["bridge.read"], kind: "bypass" };
export const fullPrincipal: Principal = {
  sub: "test-owner",
  scopes: ["bridge.read", "bridge.write", "bridge.exec", "bridge.agent"],
  kind: "bypass",
};

/** Minimal AuthService for HTTP tests; the real implementation is covered in src/auth. */
export function fakeAuth(token = "good-token", scopes = fullPrincipal.scopes): AuthService {
  return {
    async handle() {
      return null;
    },
    async verify(value, requiredScope) {
      if (value !== token) return null;
      if (requiredScope && !scopes.includes(requiredScope)) return null;
      return { ...fullPrincipal, scopes };
    },
    async isPrincipalActive(principal, requiredScope) {
      if (principal.sub !== fullPrincipal.sub) return false;
      if (requiredScope && !scopes.includes(requiredScope)) return false;
      return true;
    },
    async mintBypass() {
      return { token, id: "fake" };
    },
    listBypassTokens: () => [],
    revokeBypassToken: () => true,
    revokeAll: () => {},
    stats: () => ({ accessTokens: 0, refreshTokens: 0, bypassTokens: 0, clients: 0 }),
  };
}
