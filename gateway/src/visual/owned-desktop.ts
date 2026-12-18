// Internal-only adapter. Nothing here registers a tool or accepts a target,
// process ID, window handle, arbitrary method, executable path, or user text.
import { createHash, randomBytes } from "node:crypto";
import { closeSync, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { z } from "zod";
import type { AuthService } from "../auth/types.ts";
import { ToolError, type ToolContext } from "../tools/types.ts";
import { checkedPng, ownedPngReply } from "./owned-png.ts";
import { readManagedStatus } from "./managed-status.ts";
import { NATIVE_EVIDENCE, VisualSessionManager, type VisualSessionView } from "./sessions.ts";
import { VisualWorkerSupervisor } from "./supervisor.ts";

type Authority = Pick<AuthService, "isPrincipalActive">;
type Pins = Readonly<{ launcher: string; worker: string }>;
const operations = {
  text: { capability: "observe", method: "observe_hidden_text" },
  button: { capability: "observe", method: "observe_hidden_button" },
  frame: { capability: "screenshot", method: "capture_hidden_text" },
  visible: { capability: "screenshot", method: "capture_visible_control" },
  png: { capability: "screenshot", method: "capture_visible_png" },
  lifecycle: { capability: "screenshot", method: "check_capture_lifecycle" },
} as const;
type Operation = keyof typeof operations;
const result = z.discriminatedUnion("kind", [
  ownedPngReply,
  z.object({ kind: z.literal("lifecycle"), width: z.literal(320), height: z.literal(180),
    dpi: z.number().int().min(48).max(960), verified_frames: z.literal(2),
    resize_rejected: z.literal(true), stale_marker_rejected: z.literal(true),
    owned_overlap_verified: z.literal(true), closed_frame_rejected: z.literal(true),
    windows_destroyed: z.literal(2) }).strict(),
  z.object({ kind: z.literal("uia"), role: z.enum(["button", "text", "pane", "window"]),
    provider: z.enum(["enabled", "disabled", "unsupported", "inconsistent"]), native_enabled: z.boolean() }).strict(),
  z.object({ kind: z.literal("frame"), width: z.literal(320), height: z.literal(180),
    bytes: z.literal(230400), varied: z.boolean() }).strict(),
  z.object({ kind: z.literal("visible_frame"), width: z.literal(320), height: z.literal(180),
    bytes: z.literal(230400), pattern_verified: z.boolean() }).strict(),
  z.object({ kind: z.literal("wgc_error"), stage: z.enum(["resize", "show", "support", "factory", "create_item",
    "item_size", "d3d", "dxgi", "create_pool", "create_session", "cursor", "secondary", "subscribe",
    "start", "frame", "frame_size", "surface", "description", "readback", "copy"]),
    hresult: z.string().regex(/^0x[89A-F][A-F0-9]{7}$/) }).strict(),
  z.object({ kind: z.literal("refused"), reason: z.enum(["denied", "busy", "deadline", "identity",
    "pixel_mismatch", "codec", "bounds", "unavailable", "capture_item_unavailable", "cleanup_unverified", "unexpected"]) }).strict(),
]);

function requireProof(ok: unknown, code = "forbidden"): asserts ok {
  if (!ok) throw new ToolError("Owned desktop evidence unavailable", code);
}

/** @internal Never promote an attested buffer to pixel delivery or UIA disagreement to acceptance. */
export function checkedOwnedDesktopResult(op: Operation, value: unknown) {
  const parsed = result.safeParse(value);
  requireProof(Object.hasOwn(operations, op) && parsed.success, "worker_protocol_error");
  const data = parsed.data;
  if (data.kind === "lifecycle") {
    requireProof(op === "lifecycle", "worker_protocol_error");
    return Object.freeze({ ...data, pixels_delivered: false as const });
  }
  if (data.kind === "visible_png") {
    requireProof(op === "png", "worker_protocol_error");
    return checkedPng(data);
  }
  if (data.kind === "wgc_error") {
    requireProof(op === "lifecycle" || op === "png" || (data.stage !== "resize" && (op === "visible" || (op === "frame" && data.stage !== "show"))), "worker_protocol_error");
    return data;
  }
  if (data.kind === "visible_frame") {
    requireProof(op === "visible", "worker_protocol_error");
    return { ...data, pixels_delivered: false as const };
  }
  if (data.kind === "refused") {
    requireProof(op === "frame" || data.reason !== "capture_item_unavailable", "worker_protocol_error");
    requireProof(op === "png" || data.reason !== "codec", "worker_protocol_error");
    requireProof(op === "png" || op === "lifecycle" || data.reason !== "pixel_mismatch", "worker_protocol_error");
    return data;
  }
  if (data.kind === "frame") {
    requireProof(op === "frame", "worker_protocol_error");
    return { ...data, pixels_delivered: false as const };
  }
  requireProof((op === "text" || op === "button") && (op === "button") === (data.role === "button"), "worker_protocol_error");
  return { ...data, disabled_agreement: !data.native_enabled && data.provider === "disabled" };
}

// Worker error codes can be supplied over IPC. Never include arbitrary codes,
// provider text, errors, targets, identifiers, credentials or bytes in the CLI.
const failureCodes = new Set(["forbidden", "desktop_confirmation_lost", "visual_session_closed",
  "visual_session_stale", "visual_session_corrupt", "visual_quota_exceeded", "worker_busy",
  "worker_cancelled", "worker_frame_too_large", "worker_operation_failed", "worker_protocol_error",
  "worker_start_failed", "worker_stopped", "worker_termination_unknown", "worker_timeout", "worker_unavailable"]);
export function ownedFailureCode(error: unknown) {
  return error instanceof ToolError && failureCodes.has(error.code) ? error.code : "check_failed";
}

type GuardSnapshot = Readonly<{
  close_returned: boolean; status_closed: boolean; close_clean: boolean; fallback_stop_failed: boolean;
  supervisor_stopped: boolean; supervisor_failed: boolean; empty_job_verified: boolean;
}>;
type WgcFailure = Readonly<{ stage: string; hresult: string }>;
class DesktopObservationGuardError extends ToolError {
  constructor(readonly primary: string | null, readonly guards: GuardSnapshot, readonly wgc: WgcFailure | null) {
    super("Owned desktop evidence unavailable", "worker_termination_unknown");
  }
}

export function lifecycleFailureDetail(error: unknown) {
  return error instanceof DesktopObservationGuardError ? { primary: error.primary, guards: error.guards, wgc: error.wgc }
    : { primary: ownedFailureCode(error), guards: null, wgc: null };
}

/** @internal Preserve the close-time snapshot even if watchdog shutdown later reconciles it. */
export async function guardedDesktopObservation(op: Operation, observe: () => Promise<unknown>,
  close: () => Promise<Pick<VisualSessionView, "status" | "last_error">>,
  supervisor: Pick<VisualWorkerSupervisor, "stop" | "status" | "verifiedNativeTreeStopped">) {
  const preserveDiagnostics = op === "lifecycle" || op === "png";
  let primary: string | null = null;
  let wgc: WgcFailure | null = null;
  try {
    const observation = checkedOwnedDesktopResult(op, await observe());
    // These are strict checkedOwnedDesktopResult variants, not raw worker messages.
    if (preserveDiagnostics) {
      if (observation.kind === "wgc_error") {
        primary = "wgc_" + observation.stage;
        wgc = Object.freeze({ stage: observation.stage, hresult: observation.hresult });
      }
      if (observation.kind === "refused") primary = "refused_" + observation.reason;
    }
    return observation;
  } catch (error) {
    if (preserveDiagnostics) primary = ownedFailureCode(error);
    throw error;
  } finally {
    let closed: Awaited<ReturnType<typeof close>> | undefined;
    let fallbackStopFailed = false;
    try {
      try { closed = await close(); }
      finally {
        if (!supervisor.verifiedNativeTreeStopped(1)) {
          fallbackStopFailed = true;
          await supervisor.stop("owned desktop cleanup");
          fallbackStopFailed = false;
        }
      }
      requireProof(closed.status === "closed" && closed.last_error === null && supervisor.status === "stopped" &&
        supervisor.verifiedNativeTreeStopped(1), "worker_termination_unknown");
    } catch (error) {
      if (!preserveDiagnostics) throw error;
      throw new DesktopObservationGuardError(primary, Object.freeze({
        close_returned: !!closed, status_closed: closed?.status === "closed", close_clean: closed?.last_error === null,
        fallback_stop_failed: fallbackStopFailed, supervisor_stopped: supervisor.status === "stopped",
        supervisor_failed: supervisor.status === "failed", empty_job_verified: supervisor.verifiedNativeTreeStopped(1),
      }), wgc);
    }
  }
}

// Exact developer-only package. Only run in a trusted, private, unchanging
// development tree, with reviewed hashes. Rechecking is not a launch handle.
const directory = resolve(import.meta.dir, "../../native/visual-desktop/target/qualified");
function executable(name: string, pin: string) {
  requireProof(["synapse-worker-launcher.exe", "synapse-owned-desktop.exe", "synapse-owned-invoke.exe"].includes(name));
  requireProof(process.platform === "win32" && typeof pin === "string" && /^[a-f0-9]{64}$/.test(pin));
  const path = join(directory, name);
  const before = lstatSync(path, { bigint: true });
  requireProof(before.isFile() && before.nlink === 1n && before.ino !== 0n && before.size > 0n &&
    before.size <= 8n * 1024n * 1024n && realpathSync(path).toLowerCase() === path.toLowerCase());
  const fd = openSync(path, "r");
  try {
    const data = Buffer.alloc(Number(before.size));
    requireProof(readSync(fd, data, 0, data.length, 0) === data.length);
    for (const info of [fstatSync(fd, { bigint: true }), lstatSync(path, { bigint: true })]) {
      requireProof(info.isFile() && info.nlink === 1n && info.dev === before.dev && info.ino === before.ino &&
        info.birthtimeNs === before.birthtimeNs && info.size === before.size && info.mtimeNs === before.mtimeNs);
    }
    requireProof(createHash("sha256").update(data).digest("hex") === pin);
    return path;
  } finally { closeSync(fd); }
}

// The shared launcher inherits its parent environment. Fail closed unless
// called by a clean, dedicated qualification process, never a live gateway.
const envKeys = new Set(["SYSTEMROOT", "WINDIR", "TEMP", "TMP", "COMSPEC", "PROCESSOR_ARCHITECTURE",
  "PATH", "SYNAPSE_DESKTOP_SHA256", "SYNAPSE_LAUNCHER_SHA256"]);
// Share only the same fixed package checks with the separate test-button adapter.
export { directory as ownedDirectory, executable as ownedExecutable };
export function ownedEnvironment() {
  return Object.keys(process.env).every(key => envKeys.has(key.toUpperCase()));
}

// Shared by the release gate and the independent disposable-DB reopen.
// A completed witness cannot overrule a cleanup hold or a failed close.
export const OWNED_DESKTOP_COMPLETION = `SELECT n.session_id,n.gateway_id,s.generation,s.created_at,
    s.expires_at,s.owner_sub,s.capabilities_json
  FROM (${NATIVE_EVIDENCE}) n JOIN visual_sessions s ON s.id=n.session_id
  WHERE n.status='closed' AND n.stage='completed' AND s.target_json='{"kind":"desktop"}'
    AND s.revoked_at IS NULL AND typeof(s.closed_at)='integer' AND s.last_error IS NULL
    AND NOT EXISTS (SELECT 1 FROM visual_native_cleanup_holds WHERE session_id=s.id)`;

const inFlight = new WeakSet<VisualSessionView>();
const alias = () => randomBytes(16).toString("hex");

/**
 * Controlled synthetic windows only. A call consumes its original manager
 * lease, even on a refused native operation. No authority from serialized
 * views, no caller-selected HWND. The isolated parent must use a minimal env.
 */
export function createOwnedDesktop(manager: VisualSessionManager, auth: Authority, pins: Pins) {
  const { launcher, worker } = pins;
  const binaries = () => ({
    nativeLauncherPath: executable("synapse-worker-launcher.exe", launcher),
    child: executable("synapse-owned-desktop.exe", worker),
  });
  async function sample(op: Operation, ctx: ToolContext, opened: VisualSessionView, signal?: AbortSignal) {
    const { capability, method } = operations[op];
    const { id, generation, created_at, expires_at } = opened;
    const { db, principal: { sub, tokenId, scopes, expiresAt } } = ctx;
    const scopesJson = JSON.stringify(scopes);
    const expires = Date.parse(expires_at);
    const until = Math.min(expires, expiresAt === undefined ? Infinity : expiresAt * 1000);
    const start = Date.now(), deadline = performance.now() + (until - start);
    const validTime = () => start <= Date.now() && Date.now() < until && performance.now() < deadline;
    function admission() {
      signal?.throwIfAborted();
      requireProof(validTime() && VisualSessionManager.hasManagedOpen(manager, opened, ctx, auth));
      const session = manager.assertOpen(ctx, id, generation, capability);
      requireProof(session.target?.kind === "desktop" && Object.keys(session.target).length === 1 &&
        session.capabilities.includes("observe") &&
        session.capabilities.every(c => c === "observe" || c === "screenshot") &&
        session.created_at === created_at && session.expires_at === expires_at);
      return session;
    }
    const initial = admission();
    requireProof(tokenId && initial.worker_id === null && initial.worker_pid === null && !inFlight.has(opened));
    inFlight.add(opened);
    try {
      await manager.assertAuthorizedOpen(ctx, id, generation, capability);
      admission();
      const { nativeLauncherPath, child } = binaries();
      requireProof(ownedEnvironment());
      // No actual owner identity or access token crosses into the synthetic worker.
      // The manager associates these ephemeral aliases with the original live grant.
      const workerAlias = alias();
      const binding = [op, alias(), id.slice(3).padStart(32, "0"), workerAlias, generation].join(".");
      const supervisor = new VisualWorkerSupervisor({
        nativeLauncherPath, command: [child, op === "lifecycle" ? "--owned-capture-lifecycle" :
          op === "png" ? "--owned-visible-png" : op === "visible" ? "--owned-visible-control" : "--owned-desktop-worker"], cwd: directory,
        env: { SYNAPSE_DESKTOP_BINDING: binding },
        readyTimeoutMs: 4000, requestTimeoutMs: 4000, idleTimeoutMs: 5000, maxFrameBytes: op === "png" ? 24 * 1024 : 512, maxPending: 1,
      });
      admission();
      const bound = await manager.startNativeWorker(ctx, id, generation, supervisor);
      const observation = await guardedDesktopObservation(op, async () => {
        const checkBound = () => {
          const now = admission();
          const identity = supervisor.identity;
          requireProof(supervisor.status === "ready" && identity.generation === 1 &&
            identity.worker_id === "owned-desktop-" + workerAlias && identity.pid !== null &&
            bound.worker_pid === identity.pid && now.worker_pid === identity.pid &&
            now.worker_id === identity.worker_id && bound.worker_id === identity.worker_id);
        };
        checkBound();
        binaries();
        requireProof((await readManagedStatus(manager, opened, ctx, auth)).stage === "launch_admitted");
        checkBound();
        const raw = await manager.requestObservation(ctx, id, generation, capability, method, { binding }, { signal });
        checkBound();
        return raw;
      }, () => manager.close(ctx, id, generation), supervisor);
      signal?.throwIfAborted();
      requireProof(validTime() && !db.inTransaction && ctx.db === db && !ctx.config.lab &&
        ctx.config.accessProfile === "owner" && ctx.principal.kind === "bypass" && ctx.principal.tokenId === tokenId &&
        ctx.principal.sub === sub && ctx.principal.expiresAt === expiresAt && JSON.stringify(ctx.principal.scopes) === scopesJson);
      requireProof(db.query(`SELECT 1 FROM (${OWNED_DESKTOP_COMPLETION}) s
        JOIN auth_bypass_tokens t ON t.token_hash=?
        WHERE s.session_id=? AND s.gateway_id=? AND s.generation=?
          AND s.created_at=? AND s.expires_at=? AND s.capabilities_json=?
          AND s.owner_sub=? AND s.owner_sub='bypass:' || t.label AND t.revoked_at IS NULL AND t.scopes=?
          AND t.expires_at IS ? AND (t.expires_at IS NULL OR t.expires_at > unixepoch())`)
        .get(Date.now(), tokenId, id, manager.hostId, generation, Date.parse(created_at), expires, JSON.stringify(initial.capabilities), sub, scopesJson, expiresAt ?? null)
        && validTime(), "desktop_confirmation_lost");
      return observation;
    } finally {
      inFlight.delete(opened);
    }
  }
  return Object.freeze({
    observeText: (ctx: ToolContext, s: VisualSessionView, signal?: AbortSignal) => sample("text", ctx, s, signal),
    observeButton: (ctx: ToolContext, s: VisualSessionView, signal?: AbortSignal) => sample("button", ctx, s, signal),
    checkCaptureLifecycle: (ctx: ToolContext, s: VisualSessionView, signal?: AbortSignal) => sample("lifecycle", ctx, s, signal),
    sampleVisiblePng: (ctx: ToolContext, s: VisualSessionView, signal?: AbortSignal) => sample("png", ctx, s, signal),
    sampleVisibleControl: (ctx: ToolContext, s: VisualSessionView, signal?: AbortSignal) => sample("visible", ctx, s, signal),
    sampleFrame: (ctx: ToolContext, s: VisualSessionView, signal?: AbortSignal) => sample("frame", ctx, s, signal),
  });
}
