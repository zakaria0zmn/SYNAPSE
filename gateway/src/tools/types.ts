import { z } from "zod";
import type { Principal } from "../auth/types.ts";
import type { AccessProfile, BridgeConfig, WorkspaceConfig } from "../config.ts";
import type { Database } from "bun:sqlite";
import type { JobEngine } from "../jobs/engine.ts";
import type { WorkflowEngine } from "../workflows/engine.ts";
import { PathError, resolveToolPath, type AccessMode } from "../util/paths.ts";

export type ToolScope = "read" | "write" | "exec" | "agent";

export const SCOPE_BY_KIND: Record<ToolScope, string> = {
  read: "bridge.read",
  write: "bridge.write",
  exec: "bridge.exec",
  agent: "bridge.agent",
};

export interface ToolContext {
  principal: Principal;
  db: Database;
  config: BridgeConfig;
  engine: JobEngine;
  workflows?: WorkflowEngine;
  remote?: string;
}

export type ToolContent =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };

export interface ToolResult {
  text: string;
  structured?: unknown;
  isError?: boolean;
  /**
   * Optional native MCP content blocks. The HTTP JSON API continues to expose
   * `text`/`structured`; this field is consumed only by the MCP server.
   */
  content?: ToolContent[];
}

export type ToolSchema = Record<string, z.ZodType>;

export interface ToolDef {
  name: string;
  title: string;
  description: string;
  scope: ToolScope;
  readOnly: boolean;
  destructive?: boolean;
  schema: ToolSchema;
  handler: (args: Record<string, unknown>, ctx: ToolContext) => Promise<ToolResult>;
}

export class ToolError extends Error {
  constructor(message: string, readonly code = "tool_error") {
    super(message);
    this.name = "ToolError";
  }
}

export function ok(structured: unknown, text?: string): ToolResult {
  return { text: text ?? JSON.stringify(structured, null, 2), structured };
}

/** Machine-readable failure payload; `category` mirrors `code` for older consumers. */
export interface StructuredToolError {
  code: string;
  category: string;
  message: string;
  retryable: boolean;
  transient: boolean;
  outcome?: "not_applied" | "unknown";
  details?: Record<string, unknown>;
}

function structuredError(
  code: string,
  message: string,
  details?: Record<string, unknown>,
  readOnly = false,
): StructuredToolError {
  const outcome = ERROR_OUTCOMES[code];
  const transient = RETRYABLE_ERROR_CODES.has(code);
  return {
    code,
    category: code,
    message,
    transient,
    retryable: transient && (readOnly || code === "rate_limited") && outcome !== "unknown",
    ...(outcome ? { outcome } : {}),
    ...(details ? { details } : {}),
  };
}

export function fail(message: string, code = "tool_error", details?: Record<string, unknown>): ToolResult {
  return {
    text: message,
    isError: true,
    structured: { error: structuredError(code, message, details) },
  };
}

const OS_ERROR_CODES: Record<string, string> = {
  ENOENT: "path_not_found",
  ENOTDIR: "path_not_found",
  EACCES: "os_permission_denied",
  EPERM: "os_permission_denied",
  EISDIR: "unsupported_operation",
  ENOTSUP: "unsupported_operation",
  EPERM_LINK: "os_permission_denied",
  /** Rename across volumes cannot be expressed as a single operation. */
  EXDEV: "unsupported_operation",
  ENAMETOOLONG: "unsupported_operation",
};

export interface NormalizedError {
  /** Text kept byte-compatible with the pre-structured error format. */
  text: string;
  code: string;
  message: string;
  details?: Record<string, unknown>;
}

/**
 * Normalise a caught failure into a stable code while preserving the historic
 * text rendering (so existing clients and tests keep working).
 */
export function normalizeToolError(error: unknown): NormalizedError {
  if (error instanceof ToolError) {
    return { text: `${error.code}: ${error.message}`, code: error.code, message: error.message };
  }
  if (error instanceof z.ZodError) {
    const message = `invalid arguments: ${error.issues
      .map((i) => `${i.path.join(".")} ${i.message}`)
      .join("; ")}`;
    return {
      text: message,
      code: "invalid_arguments",
      message,
      details: {
        issues: error.issues.map((i) => ({ path: i.path.join("."), message: i.message, code: i.code })),
      },
    };
  }
  if (error instanceof PathError) {
    return { text: error.message, code: error.code, message: error.message };
  }
  const rawCode = typeof error === "object" && error !== null ? (error as { code?: unknown }).code : undefined;
  const message = error instanceof Error ? error.message : String(error);
  if (typeof rawCode === "string") {
    const mapped = OS_ERROR_CODES[rawCode];
    // JobError and other coded errors keep their own code.
    if (mapped) return { text: message, code: mapped, message, details: { os_code: rawCode } };
    return { text: message, code: rawCode, message };
  }
  return { text: message, code: "tool_error", message };
}

/** Codes where a retry may legitimately succeed without reconciling side effects first. */
const RETRYABLE_ERROR_CODES = new Set([
  "timeout",
  "git_timeout",
  "resource_busy",
  "os_busy",
  "unavailable",
  "rate_limited",
  "transport_error",
  "gateway_unavailable",
]);

/**
 * Explicit side-effect outcomes for failures where the code alone is ambiguous.
 * Omitted codes are intentionally unclassified rather than guessed.
 */
const ERROR_OUTCOMES: Record<string, "not_applied" | "unknown"> = {
  write_outcome_unknown: "unknown",
  upload_outcome_unknown: "unknown",
  input_outcome_unknown: "unknown",
  idempotency_conflict: "not_applied",
  version_mismatch: "not_applied",
  hardlink_conflict: "not_applied",
  read_only_file: "not_applied",
  write_recovery_required: "not_applied",
  replace_failed: "unknown",
};

/** Normalize an error into the shared structured payload used by every tool. */
export function errorPayload(error: unknown, readOnly = false): StructuredToolError {
  const normalized = normalizeToolError(error);
  return structuredError(normalized.code, normalized.message, normalized.details, readOnly);
}

export function errorResult(error: unknown, readOnly = false): ToolResult {
  const normalized = normalizeToolError(error);
  return {
    text: normalized.text,
    isError: true,
    structured: { error: structuredError(normalized.code, normalized.message, normalized.details, readOnly) },
  };
}

/** Internal job/audit label for owner-profile work that names no workspace shortcut. */
export const OWNER_WORKSPACE_LABEL = "@owner";

export interface ResolvedToolTarget {
  /** Absolute, canonicalised path. */
  absolute: string;
  /** Workspace-relative in the workspace profile, absolute in the owner profile. */
  display: string;
  /** Base directory the path resolved against. */
  root: string;
  /** Job/audit label: workspace or shortcut name, else "@owner". */
  label: string;
  /** Named workspace supplied by the caller, when any. */
  workspace: string | null;
  /** True when the owner profile is active. */
  ownerAccess: boolean;
  /** Config of the named workspace/shortcut, when one was supplied. */
  workspaceConfig: WorkspaceConfig | null;
}

function profileOf(ctx: ToolContext): AccessProfile {
  return ctx.config.accessProfile === "owner" ? "owner" : "workspace";
}

function lookupWorkspace(ctx: ToolContext, name: string): WorkspaceConfig {
  const cfg = ctx.config.workspaces[name];
  if (!cfg) {
    throw new ToolError(
      `unknown workspace: ${name}. Known: ${Object.keys(ctx.config.workspaces).join(", ")}`,
      "unknown_workspace",
    );
  }
  return cfg;
}

/**
 * Shared resolution used by every filesystem tool: looks up the optional or
 * required workspace, applies the active access profile and returns both the
 * absolute path and a display form.
 */
export function resolveToolTarget(
  ctx: ToolContext,
  args: Record<string, unknown>,
  opts: { pathKey?: string; mustExist?: boolean; allowLeafLink?: boolean } = {},
): ResolvedToolTarget {
  const profile = profileOf(ctx);
  const name = typeof args.workspace === "string" && args.workspace.length > 0 ? args.workspace : null;
  const pathKey = opts.pathKey ?? "path";
  const input = args[pathKey];

  if (profile === "workspace") {
    if (!name) {
      throw new ToolError(
        "workspace is required in the workspace access profile; call bridge_info for the list",
        "invalid_arguments",
      );
    }
    const cfg = lookupWorkspace(ctx, name);
    const resolved = resolveToolPath("workspace", cfg.path, input, {
      cwd: args.cwd,
      mustExist: opts.mustExist,
      allowLeafLink: opts.allowLeafLink,
    });
    return {
      absolute: resolved.absolute,
      display: resolved.display,
      root: resolved.root,
      label: name,
      workspace: name,
      ownerAccess: false,
      workspaceConfig: cfg,
    };
  }

  // Owner profile: a workspace name is a shortcut root, never a jail.
  const cfg = name ? lookupWorkspace(ctx, name) : null;
  const resolved = resolveToolPath("owner", cfg ? cfg.path : null, input, {
    cwd: args.cwd,
    defaultCwd: ctx.config.defaultCwd,
    mustExist: opts.mustExist,
    allowLeafLink: opts.allowLeafLink,
  });
  return {
    absolute: resolved.absolute,
    display: resolved.display,
    root: resolved.root,
    label: name ?? OWNER_WORKSPACE_LABEL,
    workspace: name,
    ownerAccess: true,
    workspaceConfig: cfg,
  };
}

/** Shared resolution for the working directory of exec/agent jobs. */
export function resolveToolCwd(ctx: ToolContext, args: Record<string, unknown>): ResolvedToolTarget {
  const profile = profileOf(ctx);
  const name = typeof args.workspace === "string" && args.workspace.length > 0 ? args.workspace : null;

  if (profile === "workspace") {
    if (!name) {
      throw new ToolError(
        "workspace is required in the workspace access profile; call bridge_info for the list",
        "invalid_arguments",
      );
    }
    const cfg = lookupWorkspace(ctx, name);
    const resolved = resolveToolPath("workspace", cfg.path, args.cwd, { mustExist: false });
    return {
      absolute: resolved.absolute,
      display: resolved.display,
      root: resolved.root,
      label: name,
      workspace: name,
      ownerAccess: false,
      workspaceConfig: cfg,
    };
  }

  const cfg = name ? lookupWorkspace(ctx, name) : null;
  const resolved = resolveToolPath("owner", cfg ? cfg.path : null, args.cwd, {
    defaultCwd: ctx.config.defaultCwd,
    mustExist: false,
  });
  return {
    absolute: resolved.absolute,
    display: resolved.display,
    root: resolved.root,
    label: name ?? OWNER_WORKSPACE_LABEL,
    workspace: name,
    ownerAccess: true,
    workspaceConfig: cfg,
  };
}

/** Owner profile ignores workspace readOnly/allowExec gates; workspace profile keeps them. */
export function assertWritable(ctx: ToolContext, target: ResolvedToolTarget): void {
  if (target.ownerAccess) return;
  if (target.workspaceConfig?.readOnly) {
    throw new ToolError(`workspace ${target.workspace} is read-only`, "read_only");
  }
}

/**
 * Exec and agent jobs keep the workspace gates (readOnly, allowExec) in the
 * workspace profile. The owner profile deliberately runs with the owner's own
 * account capabilities, so both gates are skipped there.
 */
export function assertExecAllowed(ctx: ToolContext, target: ResolvedToolTarget): void {
  if (target.ownerAccess) return;
  if (target.workspaceConfig?.readOnly) {
    throw new ToolError(`workspace ${target.workspace} is read-only`, "read_only");
  }
  if (target.workspaceConfig?.allowExec === false) {
    throw new ToolError(`workspace ${target.workspace} does not allow execution`, "exec_denied");
  }
}

export function accessModeOf(ctx: ToolContext): AccessMode {
  return profileOf(ctx);
}
