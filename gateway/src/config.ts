import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { homedir } from "node:os";
import { z } from "zod";
import { defaultExecShell, EXEC_SHELLS } from "./util/exec-shell.ts";

export const SCOPE_READ = "bridge.read";
export const SCOPE_WRITE = "bridge.write";
export const SCOPE_EXEC = "bridge.exec";
export const SCOPE_AGENT = "bridge.agent";
export const ALL_SCOPES = [SCOPE_READ, SCOPE_WRITE, SCOPE_EXEC, SCOPE_AGENT];

const WorkspaceSchema = z.object({
  path: z.string().min(1),
  description: z.string().optional(),
  readOnly: z.boolean().optional(),
  allowExec: z.boolean().optional(),
});

const AgentSchema = z.object({
  /** Executable name or absolute path. */
  command: z.string().min(1),
  /** argv template; "{prompt}" is replaced with the task text. */
  args: z.array(z.string()).default(["{prompt}"]),
  /** Per-agent wall clock limit. */
  timeoutMs: z.number().int().positive().max(3_600_000).default(900_000),
});

/**
 * "workspace" keeps the historic jail: every path is relative to a named
 * workspace and readOnly/allowExec/denyPatterns are enforced.
 * "owner" grants the owner's ordinary account access: absolute paths on any
 * drive, optional workspaces used only as shortcuts, no policy gates.
 * Configs written before this field existed default to "workspace".
 */
export const ACCESS_PROFILES = ["workspace", "owner"] as const;
export type AccessProfile = (typeof ACCESS_PROFILES)[number];

const ConfigSchema = z.object({
  publicUrl: z.string().url().default("http://127.0.0.1:8787"),
  host: z.string().default("127.0.0.1"),
  port: z.number().int().min(1).max(65535).default(8787),
  ownerLabel: z.string().default("Local Bridge"),
  /** Plaintext passphrase, or a Bun.password hash starting with "$argon2". */
  ownerPassphrase: z.string().min(8),
  accessProfile: z.enum(ACCESS_PROFILES).default("workspace"),
  /** Opt in to the bounded owner-only binary download route. */
  largePrivateDownloads: z.boolean().optional(),
  /** Base directory for relative paths in the owner profile; relative to this config file. */
  defaultCwd: z.string().default("."),
  dataDir: z.string().default("./data"),
  workspaces: z.record(z.string(), WorkspaceSchema).default({}),
  exec: z
    .object({
      shell: z.enum(EXEC_SHELLS).default(defaultExecShell),
      maxTimeoutMs: z.number().int().positive().default(900_000),
      defaultTimeoutMs: z.number().int().positive().default(300_000),
      maxConcurrent: z.number().int().min(1).max(8).default(3),
      /** Job output retained per job, in bytes. */
      maxOutputBytes: z.number().int().positive().default(1_048_576),
      denyPatterns: z.array(z.string()).default([]),
      env: z.record(z.string(), z.string()).default({}),
    })
    .prefault({}),
  agents: z.record(z.string(), AgentSchema).default({}),
  lab: z.boolean().default(false),
  retention: z
    .object({
      /** Existing history is preserved until the owner explicitly enables pruning. */
      enabled: z.boolean().default(false),
      /** Delete terminal jobs (and their output) older than this many days. */
      jobMaxAgeDays: z.number().int().min(1).max(3650).default(30),
      /** Keep at most this many jobs; oldest terminal jobs are deleted first. */
      jobMaxCount: z.number().int().min(100).max(1_000_000).default(5000),
      /** Delete audit rows older than this many days. */
      auditMaxAgeDays: z.number().int().min(1).max(3650).default(90),
      /** Run retention maintenance this often; 0 disables the periodic run. */
      maintenanceIntervalHours: z.number().int().min(0).max(168).default(24),
      /** Rewrite the database after pruning to release free pages; expensive but opt-in. */
      vacuumAfterPrune: z.boolean().default(false),
    })
    .prefault({}),
});

export type BridgeConfig = z.infer<typeof ConfigSchema>;
export type WorkspaceConfig = z.infer<typeof WorkspaceSchema>;

export const DEFAULT_DENY_PATTERNS = [
  "format-volume",
  "Clear-Disk",
  "Initialize-Disk",
  "Remove-Partition",
  "bcdedit",
  "vssadmin delete",
  "cipher /w",
  "reg delete HKLM",
  "net user .* /add",
  "shutdown /s",
  "Restart-Computer",
  "Stop-Computer",
];

export function expandPath(p: string): string {
  if (p === "~" || p.startsWith("~/") || p.startsWith("~\\")) {
    return join(homedir(), p.slice(1));
  }
  return p;
}

export function configPath(): string {
  return process.env.BRIDGE_CONFIG ?? join(process.cwd(), "bridge.config.json");
}

export function loadConfig(path = configPath(), envVars = process.env): BridgeConfig {
  if (!existsSync(path)) {
    throw new Error(
      `No config at ${path}. For a new installation, run: bun run src/cli.ts init --config <new-path>`,
    );
  }
  const raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  const base = dirname(resolve(path));

  const env: Record<string, unknown> = {};
  if (envVars.BRIDGE_PUBLIC_URL) env.publicUrl = envVars.BRIDGE_PUBLIC_URL;
  if (envVars.BRIDGE_PORT) env.port = Number(envVars.BRIDGE_PORT);
  if (envVars.BRIDGE_HOST) env.host = envVars.BRIDGE_HOST;
  if (envVars.BRIDGE_PASSPHRASE) env.ownerPassphrase = envVars.BRIDGE_PASSPHRASE;
  if (envVars.BRIDGE_DATA_DIR) env.dataDir = envVars.BRIDGE_DATA_DIR;
  if (raw.largePrivateDownloads === undefined && envVars.LOCAL_BRIDGE_LARGE_DOWNLOADS === "true") {
    env.largePrivateDownloads = true;
  }

  const merged = ConfigSchema.parse({ ...raw, ...env });

  if (!isAbsolute(merged.dataDir)) merged.dataDir = resolve(base, expandPath(merged.dataDir));
  merged.defaultCwd = isAbsolute(merged.defaultCwd)
    ? expandPath(merged.defaultCwd)
    : resolve(base, expandPath(merged.defaultCwd));
  for (const ws of Object.values(merged.workspaces)) {
    ws.path = isAbsolute(ws.path) ? expandPath(ws.path) : resolve(base, expandPath(ws.path));
  }
  merged.publicUrl = merged.publicUrl.replace(/\/+$/, "");
  if (merged.exec.denyPatterns.length === 0) {
    merged.exec.denyPatterns = DEFAULT_DENY_PATTERNS;
  }
  return merged;
}

export interface DefaultConfigOptions {
  /** Omitted profile produces a restricted lab configuration. */
  accessProfile?: AccessProfile;
  lab?: boolean;
  restrictScratch?: boolean;
  exclusive?: boolean;
  /** Relative to the config file, or absolute. */
  defaultCwd?: string;
}

export function writeDefaultConfig(
  path = configPath(),
  passphrase?: string,
  options: DefaultConfigOptions = {},
): BridgeConfig {
  const base = dirname(resolve(path));
  const dataDir = join(base, "data");
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const cfg: BridgeConfig = {
    publicUrl: "http://127.0.0.1:8787",
    host: "127.0.0.1",
    port: 8787,
    ownerLabel: "Local Bridge",
    ownerPassphrase: passphrase ?? generatePassphrase(),
    accessProfile: options.accessProfile ?? "workspace",
    defaultCwd: options.defaultCwd ?? ".",
    dataDir: "./data",
    workspaces: {
      scratch: {
        path: join(dataDir, "scratch"),
        description: "Workspace for local connectivity and file checks.",
        ...((options.restrictScratch ?? (options.accessProfile === undefined)) ? {readOnly:true, allowExec:false} : {}),
      },
    },
    exec: {
      shell: defaultExecShell(),
      maxTimeoutMs: 900_000,
      defaultTimeoutMs: 300_000,
      maxConcurrent: 3,
      maxOutputBytes: 1_048_576,
      denyPatterns: DEFAULT_DENY_PATTERNS,
      env: {},
    },
    agents: {},
    lab: options.lab ?? (options.accessProfile === undefined),
    retention: {
      enabled: false,
      jobMaxAgeDays: 30,
      jobMaxCount: 5000,
      auditMaxAgeDays: 90,
      maintenanceIntervalHours: 24,
      vacuumAfterPrune: false,
    },
  };
  mkdirSync(cfg.workspaces.scratch!.path, { recursive: true });
  writeFileSync(path, JSON.stringify(cfg, null, 2) + "\n", { encoding: "utf8", mode: 0o600, flag: options.exclusive ? "wx" : "w" });
  return cfg;
}

export function generatePassphrase(): string {
  return randomBytes(24).toString("base64url");
}
