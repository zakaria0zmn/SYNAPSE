// Unregistered, dedicated qualification adapter. Exactly one fresh button in a
// single-use private process. No target, selector, control text or method input.
import { randomBytes } from "node:crypto";
import { win32 } from "node:path";
import { z } from "zod";
import type { AuthService } from "../auth/types.ts";
import { ToolError, type ToolContext } from "../tools/types.ts";
import { ownedDirectory, ownedEnvironment, ownedExecutable } from "./owned-desktop.ts";
import { readManagedStatus } from "./managed-status.ts";
import { NATIVE_EVIDENCE, VisualSessionManager, type VisualSessionView } from "./sessions.ts";
import { VisualWorkerSupervisor } from "./supervisor.ts";

type Authority = Pick<AuthService, "isPrincipalActive">;
type Pins = Readonly<{ launcher: string; worker: string }>;
const fresh = () => randomBytes(16).toString("hex");
const busy = new WeakSet<VisualSessionView>();
const grant = '["observe","semantic_interact"]';
const ready = z.object({
  kind: z.literal("ready_button"), ref: z.string().length(32).regex(/^[0-9a-f]+$/),
  revision: z.literal(1), clicks: z.literal(0), enabled: z.literal(true),
}).strict();
const applied = ready.extend({
  kind: z.literal("applied_button"), previous_revision: z.literal(1),
  revision: z.literal(2), clicks: z.literal(1),
}).strict();

function check(ok: unknown, code = "forbidden"): asserts ok {
  if (!ok) throw new ToolError("Owned button evidence unavailable", code);
}

/** @internal Require canonical local Windows roots before constructing the private child env. */
export function ownedSystemDrive(env: NodeJS.ProcessEnv) {
  const root = env.SystemRoot, windows = env.WINDIR;
  check(root && /^[A-Za-z]:\\[^\\/:*?"<>|\0]+(?:\\[^\\/:*?"<>|\0]+)*$/.test(root) &&
    win32.isAbsolute(root) && win32.normalize(root) === root && windows?.toLowerCase() === root.toLowerCase());
  const drive = win32.parse(root).root.slice(0, 2);
  check(env.SystemDrive === undefined || env.SystemDrive.toUpperCase() === drive.toUpperCase());
  return drive;
}

/** @internal Only accepts bounded JSON from the pinned IPC channel. */
export function checkedOwnedButton(stage: "ready" | "applied", ref: string, raw: unknown) {
  const result = (stage === "ready" ? ready : applied).safeParse(raw);
  check((stage === "ready" || stage === "applied") && result.success &&
    result.data.ref === ref && ref !== "0".repeat(32), "worker_protocol_error");
  return Object.freeze(result.data);
}

const admitted = "session.owned_button_admitted";
const verified = "session.owned_button_verified";
const unknown = "session.owned_button_unknown";

// Autocommit a non-secret receipt, then re-read. Never use a nested savepoint
// as permission to invoke. An orphaned admission is unresolved, not replayable.
function append(db: ToolContext["db"], id: string, kind: string, detail: string) {
  check(!db.inTransaction, "worker_busy");
  const now = Date.now();
  db.run(`INSERT INTO visual_session_events(session_id,seq,kind,detail_json,created_at)
    SELECT ?,COALESCE(MAX(seq),0)+1,?,?,? FROM visual_session_events WHERE session_id=?`,
    [id, kind, detail, now, id]);
  check(!db.inTransaction && db.query(`SELECT 1 FROM visual_session_events
    WHERE changes()=1 AND session_id=? AND kind=? AND detail_json=? AND created_at=?
    AND seq=(SELECT MAX(seq) FROM visual_session_events WHERE session_id=?)`).get(id, kind, detail, now, id),
    "worker_busy");
}

/** @internal Not registered as a gateway tool or composable workflow action. */
export function createOwnedInvocation(manager: VisualSessionManager, auth: Authority, pins: Pins) {
  const { worker, launcher } = pins;
  function binaries() {
    check(ownedEnvironment());
    return {
      child: ownedExecutable("synapse-owned-invoke.exe", worker),
      nativeLauncherPath: ownedExecutable("synapse-worker-launcher.exe", launcher),
    };
  }

  async function invokeOwnedButton(ctx: ToolContext, opened: VisualSessionView, signal?: AbortSignal) {
    check(VisualSessionManager.hasManagedOpen(manager, opened, ctx, auth) && !busy.has(opened));
    const { id, generation, created_at, expires_at } = opened;
    const { db, principal: { sub, tokenId, scopes, expiresAt } } = ctx;
    const scopesJson = JSON.stringify(scopes);
    const expiry = Date.parse(expires_at);
    const started = Date.now(), until = Math.min(expiry, expiresAt === undefined ? Infinity : expiresAt * 1000);
    const deadline = performance.now() + (until - started);
    const valid = (margin = 0) => started <= Date.now() && Date.now() + margin < until &&
      performance.now() + margin < deadline;
    function live() {
      signal?.throwIfAborted();
      check(valid() && VisualSessionManager.hasManagedOpen(manager, opened, ctx, auth));
      const view = manager.assertOpen(ctx, id, generation, "semantic_interact");
      check(JSON.stringify(view.target) === '{"kind":"desktop"}' && JSON.stringify(view.capabilities) === grant &&
        view.created_at === created_at && view.expires_at === expires_at && view.gateway_id === manager.hostId);
      return view;
    }
    const first = live();
    check(tokenId && first.worker_id === null && first.worker_pid === null);
    const ref = fresh(), alias = fresh(), nonce = fresh();
    const intent = Object.freeze({ request_id: fresh(), op: "invoke_button", expected_revision: 1 } as const);
    const detail = JSON.stringify(intent);
    let dispatched = false;
    busy.add(opened);
    try {
      await manager.assertAuthorizedOpen(ctx, id, generation, "semantic_interact");
      live();
      const { child, nativeLauncherPath } = binaries();
      const supervisor = new VisualWorkerSupervisor({
        nativeLauncherPath, command: [child, "--private-owned-button"], cwd: ownedDirectory,
        env: { SystemDrive: ownedSystemDrive(process.env), SYNAPSE_INVOKE_BINDING: [alias, ref, nonce].join(".") },
        readyTimeoutMs: 4000, requestTimeoutMs: 3000, idleTimeoutMs: 5000, maxFrameBytes: 512, maxPending: 1,
      });
      live();
      const bound = await manager.startNativeWorker(ctx, id, generation, supervisor);
      // Also re-read the exact token and original admission synchronously.
      // No async boundary between this final check and the action write.
      const authorized = (stage: "admitted" | "completed") => {
        signal?.throwIfAborted();
        const p = ctx.principal;
        check(valid() && !db.inTransaction && db === ctx.db && ctx.config.accessProfile === "owner" &&
          ctx.config.lab === false && p.kind === "bypass" && p.sub === sub && p.tokenId === tokenId &&
          p.expiresAt === expiresAt && JSON.stringify(p.scopes) === scopesJson);
        check(db.query(`SELECT 1 FROM (${NATIVE_EVIDENCE}) n JOIN visual_sessions s ON n.session_id=s.id
          JOIN auth_bypass_tokens t ON t.token_hash=?
          WHERE s.id=? AND n.gateway_id=? AND n.stage=? AND s.generation=?
          AND NOT EXISTS (SELECT 1 FROM visual_native_cleanup_holds WHERE session_id=s.id)
          AND s.status=? AND s.revoked_at IS NULL AND s.last_error IS NULL AND (s.status='open')=(s.closed_at IS NULL) AND s.created_at=? AND s.expires_at=?
          AND s.target_json='{"kind":"desktop"}' AND s.capabilities_json=? AND s.owner_sub=?
          AND s.owner_sub='bypass:'||t.label AND t.scopes=? AND t.revoked_at IS NULL AND t.expires_at IS ?
          AND (t.expires_at IS NULL OR t.expires_at>unixepoch()) AND s.expires_at>unixepoch('subsec')*1000
          AND EXISTS (SELECT 1 FROM visual_session_events e WHERE e.session_id=s.id AND e.seq=4
            AND e.kind=? AND e.detail_json=? AND e.created_at BETWEEN n.admitted_at AND ?)`)
          .get(Date.now(), tokenId, id, manager.hostId, stage, generation, stage === "admitted" ? "open" : "closed",
            Date.parse(created_at), expiry, grant, sub, scopesJson, expiresAt ?? null, admitted, detail, Date.now()) && valid(),
          "desktop_confirmation_lost");
      };
      let evidence;
      try {
        const identity = () => {
          const view = live(), current = supervisor.identity;
          check(supervisor.status === "ready" && current.generation === 1 && current.pid !== null &&
            current.worker_id === "owned-invoke-" + alias && current.worker_id === bound.worker_id &&
            current.worker_id === view.worker_id && current.pid === bound.worker_pid && current.pid === view.worker_pid);
        };
        identity();
        binaries();
        const observation = await manager.requestObservation(ctx, id, generation, "observe",
          "owned_button_observe", { ref }, { signal });
        checkedOwnedButton("ready", ref, observation);
        identity();
        await manager.assertAuthorizedOpen(ctx, id, generation, "semantic_interact");
        check((await readManagedStatus(manager, opened, ctx, auth)).stage === "launch_admitted");
        identity();
        append(db, id, admitted, detail);
        authorized("admitted");
        identity();
        check(valid(3000), "visual_session_closed");
        dispatched = true;
        // Private supervisor retained inside this closure. Never dispatch the
        // mutation via the manager's observation-only path.
        const response = await supervisor.request("owned_button_invoke", { ref, expected_revision: 1, nonce }, { signal });
        identity();
        await manager.assertAuthorizedOpen(ctx, id, generation, "semantic_interact");
        identity();
        authorized("admitted");
        evidence = checkedOwnedButton("applied", ref, response);
        check(evidence.kind === "applied_button", "worker_protocol_error");
      } finally {
        let closed;
        try { closed = await manager.close(ctx, id, generation); }
        finally {
          if (!supervisor.verifiedNativeTreeStopped(1)) await supervisor.stop("owned invocation cleanup");
        }
        check(closed.status === "closed" && closed.last_error === null && supervisor.status === "stopped" &&
          supervisor.verifiedNativeTreeStopped(1), "worker_termination_unknown");
      }
      authorized("completed");
      const receipt = Object.freeze({ ...intent, revision: evidence.revision, clicks: evidence.clicks } as const);
      append(db, id, verified, JSON.stringify(receipt));
      authorized("completed");
      return receipt;
    } catch (error) {
      if (!dispatched) throw error;
      try { append(db, id, unknown, detail); } catch { /* Preserve unresolved admission. */ }
      throw new ToolError("Owned invocation outcome unknown; do not replay", "input_outcome_unknown");
    } finally { busy.delete(opened); }
  }
  return Object.freeze({ invokeOwnedButton });
}
