import type { Database } from "bun:sqlite";
import { join } from "node:path";
import { mkdirSync, readFileSync } from "node:fs";
import type { BridgeConfig } from "../config.ts";
import { appendAudit, claimKv, getKv, setKv } from "../db.ts";
import { createHash } from "node:crypto";
import { goalAllowsJob } from "./goal-state.ts";
import { linuxShellPath } from "../util/exec-shell.ts";

export type JobStatus =
  | "queued"
  | "running"
  | "succeeded"
  | "failed"
  | "cancelled"
  | "timed_out"
  | "interrupted";

export interface Job {
  id: string;
  workspace: string;
  kind: string;
  label: string | null;
  command: string;
  cwd: string;
  status: JobStatus;
  exitCode: number | null;
  pid: number | null;
  createdAt: number;
  startedAt: number | null;
  endedAt: number | null;
  idemKey: string | null;
  timeoutMs: number;
  outputBytes: number;
  truncated: boolean;
  error: string | null;
  meta: Record<string, unknown> | null;
}

export interface CreateJobInput {
  workspace: string;
  command: string;
  cwd: string;
  timeoutMs?: number;
  idemKey?: string;
  label?: string;
  kind?: string;
  meta?: Record<string, unknown>;
  /**
   * Owner access profile only: the job runs with the owner's ordinary account
   * capabilities, so the named workspace need not exist and allowExec/deny
   * patterns are not applied. Workspace-profile callers leave this unset and
   * keep every gate.
   */
  ownerAccess?: boolean;
  /** Queue the job without scheduling it, so a coordinator can persist its linkage first. */
  deferStart?: boolean;
}

export interface OutputPage {
  jobId: string;
  status: JobStatus;
  chunks: Array<{ seq: number; stream: "stdout" | "stderr" | "system"; data: string }>;
  nextSeq: number;
  outputBytes: number;
  truncated: boolean;
  hasMore: boolean;
}

export class JobError extends Error {
  constructor(message: string, readonly code = "job_error") {
    super(message);
  }
}

interface JobRow {
  id: string;
  workspace: string;
  kind: string;
  label: string | null;
  command: string;
  cwd: string;
  status: string;
  exit_code: number | null;
  pid: number | null;
  created_at: number;
  started_at: number | null;
  ended_at: number | null;
  idem_key: string | null;
  timeout_ms: number;
  output_bytes: number;
  truncated: number;
  error: string | null;
  meta_json: string | null;
}

function toJob(r: JobRow): Job {
  let meta: Record<string, unknown> | null = null;
  if (r.meta_json) {
    try {
      meta = JSON.parse(r.meta_json) as Record<string, unknown>;
    } catch {
      meta = null;
    }
  }
  return {
    id: r.id,
    workspace: r.workspace,
    kind: r.kind,
    label: r.label,
    command: r.command,
    cwd: r.cwd,
    status: r.status as JobStatus,
    exitCode: r.exit_code,
    pid: r.pid,
    createdAt: r.created_at,
    startedAt: r.started_at,
    endedAt: r.ended_at,
    idemKey: r.idem_key,
    timeoutMs: r.timeout_ms,
    outputBytes: r.output_bytes,
    truncated: r.truncated === 1,
    error: r.error,
    meta,
  };
}

interface ProcessInputPipe {
  write(data: Uint8Array): number | Promise<number>;
  flush(): number | Promise<number>;
  end(): number | Promise<number>;
}

interface ProcessInputState {
  sink: ProcessInputPipe;
  closed: boolean;
  busy: boolean;
}

interface ProcessInputReceipt {
  fingerprint: string;
  state: "pending" | "accepted";
  bytes: number;
  closed: boolean;
}

function receiptHash(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

const CHUNK_LIMIT = 64 * 1024;
const TRUNCATION_MARKER = "\n[output truncated: limit reached]\n";

// Holds, not ownership grants. Old writers may have committed only one link.
// Use CASE rather than optimistic JSON extraction: malformed evidence must survive.
export const WORKFLOW_HOLD_SQL = `(
  EXISTS (SELECT 1 FROM workflow_job_refs r WHERE r.job_id=jobs.id)
  OR EXISTS (SELECT 1 FROM workflow_steps s WHERE s.job_id=jobs.id)
  OR EXISTS (SELECT 1 FROM workflow_attempts a WHERE a.job_id=jobs.id)
  OR COALESCE(jobs.idem_key GLOB 'workflow:wf_*:*',0)
  OR COALESCE(jobs.label GLOB 'workflow:wf_*:*',0)
  OR CASE WHEN jobs.meta_json IS NULL THEN 0
          WHEN NOT json_valid(jobs.meta_json) THEN 1
          ELSE json_type(jobs.meta_json)<>'object'
            OR json_type(jobs.meta_json,'$.workflow_id') IS NOT NULL
            OR json_type(jobs.meta_json,'$.step_id') IS NOT NULL
            OR json_type(jobs.meta_json,'$.workflow_binding') IS NOT NULL END
  OR EXISTS (SELECT 1 FROM workflow_events WHERE
    CASE WHEN json_valid(detail_json) THEN json_extract(detail_json,'$.job_id') END=jobs.id)
  OR EXISTS (SELECT 1 FROM workflow_steps WHERE op='exec' AND
    CASE WHEN json_valid(result_json) THEN json_extract(result_json,'$.job_id') END=jobs.id)
  OR EXISTS (SELECT 1 FROM workflow_steps WHERE op='exec' AND
    CASE WHEN json_valid(result_json) THEN json_extract(result_json,'$.adopted_job_id') END=jobs.id)
  OR EXISTS (SELECT 1 FROM workflow_events WHERE detail_json IS NOT NULL AND
    CAST(CASE WHEN json_valid(detail_json) THEN json_extract(detail_json,'$.adopted_job_id') END AS TEXT)=jobs.id)
  OR EXISTS (SELECT 1 FROM workflow_attempts WHERE result_json IS NOT NULL AND
    CAST(CASE WHEN json_valid(result_json) THEN json_extract(result_json,'$.job_id') END AS TEXT)=jobs.id)
  OR EXISTS (SELECT 1 FROM workflow_attempts WHERE result_json IS NOT NULL AND
    CAST(CASE WHEN json_valid(result_json) THEN json_extract(result_json,'$.adopted_job_id') END AS TEXT)=jobs.id)
  OR (jobs.kind='exec' AND CASE WHEN json_valid(jobs.meta_json)
      THEN json_extract(jobs.meta_json,'$.standalone_version') IS NOT 1 ELSE 1 END
    AND (EXISTS (SELECT 1 FROM workflow_steps s WHERE s.op='exec' AND s.job_id IS NULL
      AND (s.attempt>0 OR s.started_at IS NOT NULL OR s.status IN ('dispatching','running','unknown')
        OR EXISTS (SELECT 1 FROM workflow_events e WHERE e.workflow_id=s.workflow_id
          AND e.step_id=s.step_id)))
      OR EXISTS (SELECT 1 FROM workflow_attempts a LEFT JOIN workflow_steps s USING (workflow_id,step_id)
        WHERE s.step_id IS NULL OR (s.op='exec' AND a.job_id IS NULL))))
)`;

/** Immutable binding material, not a signature against hostile database edits. */
export function workflowBindingReceipt(db: Database, jobId: string): string {
  const rows = db.query(`SELECT w.id,w.owner_sub,w.access_profile,w.scopes_json,w.token_id,w.client_id,w.token_kind,
      w.workspace,w.workspace_root,w.cwd_input,w.meta_json,w.definition_json,w.fingerprint,w.failure_policy,w.deadline_at,w.created_at,
      s.step_id,s.op,s.args_json,s.depends_json,s.verify_json,s.retry_json,s.timeout_ms,s.attempt,s.started_at,s.deadline_at,
      j.id,j.kind,j.workspace,j.label,j.idem_key,j.command,j.cwd,j.timeout_ms,j.created_at,j.meta_json
    FROM jobs j JOIN workflow_steps s ON s.job_id=j.id JOIN workflows w ON w.id=s.workflow_id
    WHERE j.id=? LIMIT 2`).values(jobId);
  if (rows.length !== 1) throw new JobError("Ambiguous workflow binding", "recovery_requires_reconciliation");
  return createHash("sha256").update(JSON.stringify(["workflow-exec-v1",rows[0]])).digest("hex");
}

/** Cancellation/rollback authority only. No legacy evidence authorizes execution. */
export function workflowJobOwner(db: Database, jobId: string): string | null {
  const raw = db.query("SELECT * FROM jobs WHERE id=?").get(jobId) as JobRow | null;
  if (!raw || raw.kind !== "exec") return null;
  const job = toJob(raw), meta = job.meta;
  if (!meta || typeof meta !== "object" || "standalone_version" in meta || JSON.stringify(meta) !== raw.meta_json ||
      typeof meta.workflow_id !== "string" || typeof meta.step_id !== "string" || meta.attempt !== 1) return null;
  const owner = meta.workflow_id, step = meta.step_id;
  const label = "workflow:" + owner + ":" + step;
  if ((job.label !== null && job.label !== label) || (job.idemKey !== null && job.idemKey !== label + ":1")) return null;
  const target = db.query(`SELECT 1 FROM workflows w JOIN workflow_steps s ON w.id=s.workflow_id
    WHERE w.id=? AND w.access_profile='owner' AND s.step_id=? AND s.attempt=1 AND s.op='exec'
      AND CASE WHEN json_valid(s.args_json) THEN json_extract(s.args_json,'$.command') END=?
      AND w.workspace_root=? AND (w.workspace=? OR (w.workspace IS NULL AND ? IN ('@owner',w.workspace_root)))`)
    .get(owner,step,job.command,job.cwd,job.workspace,job.workspace);
  if (!target) return null;
  // Check both directions: the job belongs to only this tuple and each
  // pointer for the tuple belongs to only this job. Metadata never suffices.
  const links = db.query(`SELECT workflow_id,step_id,attempt,job_id FROM workflow_job_refs WHERE job_id=? OR (workflow_id=? AND step_id=?)
    UNION ALL SELECT workflow_id,step_id,attempt,job_id FROM workflow_steps WHERE job_id=? OR (workflow_id=? AND step_id=?)
    UNION ALL SELECT workflow_id,step_id,attempt,job_id FROM workflow_attempts WHERE job_id=? OR (workflow_id=? AND step_id=?) LIMIT 4`)
    .all(jobId,owner,step,jobId,owner,step,jobId,owner,step) as {workflow_id:string;step_id:string;attempt:number;job_id:string|null}[];
  if (links.length !== 3 || links.some(link => link.workflow_id !== owner || link.step_id !== step ||
      link.attempt !== 1 || link.job_id !== jobId)) return null;
  // Older receipts sometimes carried the only surviving job id. They can
  // contradict ownership, but cannot replace a missing direct pointer.
  if (db.query(`SELECT 1 FROM (
      SELECT workflow_id,step_id,detail_json AS payload FROM workflow_events
      UNION ALL SELECT workflow_id,step_id,result_json FROM workflow_steps WHERE op='exec'
      UNION ALL SELECT workflow_id,step_id,result_json FROM workflow_attempts
    ) WHERE payload IS NOT NULL AND CASE
      WHEN workflow_id=? AND step_id=? THEN CASE WHEN NOT json_valid(payload) THEN 1 ELSE
        (json_type(payload,'$.job_id') IS NOT NULL AND json_extract(payload,'$.job_id') IS NOT ?)
        OR (json_type(payload,'$.adopted_job_id') IS NOT NULL AND json_extract(payload,'$.adopted_job_id') IS NOT ?) END
      WHEN json_valid(payload) THEN json_extract(payload,'$.job_id')=? OR json_extract(payload,'$.adopted_job_id')=? END
    LIMIT 1`).get(owner,step,jobId,jobId,jobId,jobId)) return null;
  const markers = db.query(`SELECT workflow_id,step_id,detail_json FROM workflow_events WHERE kind='step.dispatched'
    AND CASE WHEN json_valid(detail_json) THEN json_extract(detail_json,'$.job_id') END=? LIMIT 2`)
    .all(jobId) as {workflow_id:string;step_id:string;detail_json:string}[];
  if (meta.workflow_binding === undefined) return markers.length === 0 ? owner : null;
  const marker = markers[0];
  if (meta.workflow_binding !== 1 || markers.length !== 1 ||
      marker?.workflow_id !== owner || marker.step_id !== step || job.label !== label || job.idemKey !== label + ":1") return null;
  const expected = { op:"exec", attempt:1, job_id:jobId, binding_v1:workflowBindingReceipt(db,jobId) };
  return marker.detail_json === JSON.stringify(expected) ? owner : null;
}

/** Linux-only identity for an explicitly created process-group/session leader. */
function linuxGroupLeader(pid: number): string | undefined {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const fields = stat.slice(stat.lastIndexOf(")") + 1).trim().split(/\s+/);
    if (fields[2] !== String(pid) || fields[3] !== String(pid) || !/^\d+$/.test(fields[19] ?? "")) return;
    return fields[19];
  } catch {
    return undefined;
  }
}

export class JobEngine {
  private running = new Set<string>();
  private activeChildren = new Map<string, {
    proc: ReturnType<typeof Bun.spawn>;
    outputAbort: AbortController;
    groupLeader?: string;
  }>();
  private interactive = new Map<string, ProcessInputState>();
  private cancelled = new Set<string>();
  private waiters = new Map<string, Set<() => void>>();
  private queue: string[] = [];
  private stopped = false;
  private admissionReady = false;
  private completionListeners = new Set<(job: Job) => void>();
  private workflowAdmission?: (job: Job) => Promise<() => number>;
  setWorkflowAdmission(check: (job: Job) => Promise<() => number>): void { this.workflowAdmission = check; }

  constructor(
    private readonly db: Database,
    private readonly config: BridgeConfig,
    private readonly log: (event: string, detail?: string) => void = () => {},
    options: { deferStartupAdmission?: boolean } = {},
  ) {
    this.recover();
    if (!options.deferStartupAdmission) this.activateStartupAdmission();
  }

  private notifyCompletion(job: Job): void {
    for (const listener of this.completionListeners) {
      try { listener(job); }
      catch (error) { this.log("job.listener.error", error instanceof Error ? error.message : String(error)); }
    }
  }

  private notifyWaiters(id: string): void {
    const set = this.waiters.get(id);
    if (!set) return;
    this.waiters.delete(id);
    for (const wake of set) wake();
  }

  /** Register a synchronous completion observer. Listener failures never affect job state. */
  onComplete(listener: (job: Job) => void): () => void {
    this.completionListeners.add(listener);
    return () => this.completionListeners.delete(listener);
  }

  /** Schedule an already-persisted queued job. Safe to call repeatedly. */
  start(id: string): boolean {
    const job = this.get(id);
    if (!this.admissionReady || !job || job.status !== "queued" || this.stopped) return false;
    if (this.held(id) && (!this.workflowAdmission || job.meta?.workflow_binding !== 1 || !workflowJobOwner(this.db,id))) return false;
    this.scheduleJobs([id]);
    return true;
  }

  private held(id: string): boolean {
    return !!this.db.query(`SELECT 1 FROM jobs WHERE id=? AND ${WORKFLOW_HOLD_SQL}`).get(id);
  }

  private recover(): void {
    const now = Date.now();
    this.db.run(
      "UPDATE jobs SET status = 'interrupted', ended_at = ?, error = COALESCE(error, 'gateway restarted while the job was running') WHERE status = 'running'",
      [now],
    );
    this.db.run(
      "UPDATE jobs SET status = 'interrupted', ended_at = ?, error = COALESCE(error, 'gateway restarted before the interactive process started') WHERE kind = 'interactive' AND status = 'queued'",
      [now],
    );
  }

  /** cmdServe opens this barrier only after synchronous workflow recovery succeeds. */
  activateStartupAdmission(): void {
    if (this.admissionReady || this.stopped) return;
    const queued = this.db.query(
      `SELECT id FROM jobs WHERE status='queued' AND started_at IS NULL AND ended_at IS NULL
         AND pid IS NULL AND NOT ${WORKFLOW_HOLD_SQL} ORDER BY created_at`,
    ).all() as Array<{
      id: string;
    }>;
    this.admissionReady = true;
    for (const row of queued) this.queue.push(row.id);
    if (queued.length > 0) queueMicrotask(() => this.pump());
  }

  get(id: string): Job | null {
    const row = this.db.query("SELECT * FROM jobs WHERE id = ?").get(id) as JobRow | null;
    return row ? toJob(row) : null;
  }

  /** Timestamp of the first recorded output chunk, or null when nothing was written. */
  firstOutputAt(id: string): number | null {
    const row = this.db.query("SELECT MIN(created_at) AS at FROM job_output WHERE job_id = ?").get(id) as
      | { at: number | null }
      | null;
    return row?.at ?? null;
  }

  list(opts: { workspace?: string; status?: string; limit?: number } = {}): Job[] {
    const limit = Math.min(Math.max(opts.limit ?? 20, 1), 100);
    const where: string[] = [];
    const params: unknown[] = [];
    if (opts.workspace) {
      where.push("workspace = ?");
      params.push(opts.workspace);
    }
    if (opts.status) {
      where.push("status = ?");
      params.push(opts.status);
    }
    const sql = `SELECT * FROM jobs ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY created_at DESC LIMIT ?`;
    params.push(limit);
    return (this.db.query(sql).all(...(params as never[])) as JobRow[]).map(toJob);
  }

  private validateCreate(input: CreateJobInput): number {
    if (!this.admissionReady) throw new JobError("Startup reconciliation is incomplete", "recovery_requires_reconciliation");
    const ownerAccess = input.ownerAccess === true;
    const cfgWs = this.config.workspaces[input.workspace];
    if (!ownerAccess) {
      if (!cfgWs) throw new JobError(`unknown workspace: ${input.workspace}`, "unknown_workspace");
      if (cfgWs.allowExec === false) throw new JobError(`workspace ${input.workspace} does not allow execution`, "exec_denied");
      if (this.config.exec.denyPatterns.length) {
        for (const pattern of this.config.exec.denyPatterns) {
          if (new RegExp(pattern, "i").test(input.command)) {
            throw new JobError(`command blocked by policy: ${pattern}`, "blocked_command");
          }
        }
      }
    }
    return Math.min(
      Math.max(input.timeoutMs ?? this.config.exec.defaultTimeoutMs, 1_000),
      this.config.exec.maxTimeoutMs,
    );

  }

  goalJobs(id: string, subject: string, activeOnly = false): Job[] {
    // JSON metadata is assigned by goal_exec; plain exec cannot supply it.
    const state = activeOnly ? " AND status IN ('queued', 'running')" : "";
    const sql = "SELECT * FROM jobs WHERE CASE WHEN json_valid(meta_json) THEN " +
      "json_extract(meta_json, '$.managedGoalId') = ? AND json_extract(meta_json, '$.managedGoalSubject') = ? ELSE 0 END" +
      state + " ORDER BY created_at, id";
    return (this.db.query(sql).all(id, subject) as JobRow[]).map(toJob);
  }

  goalBoundToOtherSubject(id: string, subject: string): boolean {
    return !!this.db.query("SELECT 1 FROM jobs WHERE CASE WHEN json_valid(meta_json) THEN " +
      "json_extract(meta_json, '$.managedGoalId') = ? AND json_extract(meta_json, '$.managedGoalSubject') <> ? ELSE 0 END LIMIT 1")
      .get(id, subject);
  }

  goalJobForKey(id: string, subject: string, key: string): Job | null {
    const row = this.db.query("SELECT * FROM jobs WHERE workspace = ? AND idem_key = ?").get("@owner", key) as JobRow | null;
    const job = row ? toJob(row) : null;
    return job?.meta?.managedGoalId === id && job.meta.managedGoalSubject === subject ? job : null;
  }

  /** Coordinator-only insertion. Never deduplicate, create a directory or schedule here. */
  insertWorkflowJob(db: Database, input: CreateJobInput): Job {
    if (db !== this.db || !db.inTransaction || this.config.accessProfile !== "owner" ||
        input.kind !== "exec" || !input.ownerAccess || input.meta?.workflow_binding !== 1 || !input.idemKey) {
      throw new JobError("Missing workflow transaction", "forbidden");
    }
    return this.insertQueuedJob(input, this.validateCreate(input), true);
  }

  create(input: CreateJobInput): { job: Job; deduplicated: boolean } {
    const timeoutMs = this.validateCreate(input);
    if ([input.idemKey,input.label].some(value => value && /^workflow:wf_.*:/s.test(value))) {
      throw new JobError("Reserved workflow identity", "idempotency_conflict");
    }
    if (input.idemKey) {
      const existing = this.db
        .query("SELECT * FROM jobs WHERE workspace = ? AND idem_key = ?")
        .get(input.workspace, input.idemKey) as JobRow | null;
      if (existing) {
        // The agent command is only a 160-character preview. Match the full
        // gateway-written metadata and effective timeout, including on replay
        // of interrupted jobs. A conflict never releases the original key.
        if (existing.kind !== (input.kind ?? "exec") ||
            (existing.kind === "agent" && (
              existing.cwd !== input.cwd || existing.timeout_ms !== timeoutMs || existing.label !== input.label ||
              typeof input.meta?.agent !== "string" || input.meta.agent !== input.label ||
              typeof input.meta.prompt !== "string" || existing.meta_json !== JSON.stringify(input.meta)
            ))) {
          throw new JobError("Job key was used for a different request", "idempotency_conflict");
        }
        return { job: toJob(existing), deduplicated: true };
      }
    }

    mkdirSync(input.cwd, { recursive: true });
    const job = this.insertQueuedJob(input, timeoutMs);
    if (!input.deferStart) this.scheduleJobs([job.id]);
    return { job, deduplicated: false };
  }

  /** Submit approved independent commands together, with all jobs and the retry receipt atomic. */
  createExecBatch(
    base: Omit<CreateJobInput, "command" | "idemKey" | "kind" | "label">,
    commands: string[],
    idempotencyKey: string,
  ): { jobs: Job[]; deduplicated: boolean } {
    if (!commands.length || commands.length > 8) throw new JobError("Expected one to eight commands", "invalid_arguments");
    const children = commands.map(command => ({ ...base, command }));
    const limits = children.map(child => this.validateCreate(child));
    const sha = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
    const key = "exec_batch:" + sha([base.workspace, idempotencyKey]);
    const fingerprint = base.meta?.shell ? sha([base.cwd, limits, commands, base.meta.shell]) : sha([base.cwd, limits, commands]);
    const submit = this.db.transaction(() => {
      const prior = getKv(this.db, key);
      if (prior !== null) {
        const receipt = JSON.parse(prior) as { fingerprint: string; ids: string[] };
        if (receipt.fingerprint !== fingerprint) {
          throw new JobError("Batch key was used for a different set of commands", "idempotency_conflict");
        }
        const jobs = receipt.ids.map(id => this.get(id));
        if (jobs.some(job => !job)) throw new JobError("A saved batch job is missing; do not resubmit", "batch_receipt_incomplete");
        return { jobs: jobs as Job[], deduplicated: true };
      }
      mkdirSync(base.cwd, { recursive: true });
      const jobs = children.map((child, i) => this.insertQueuedJob(child, limits[i]!));
      setKv(this.db, key, JSON.stringify({ fingerprint, ids: jobs.map(job => job.id) }));
      const ref = this.db.prepare("INSERT OR REPLACE INTO job_receipt_refs (job_id, receipt_key, created_at) VALUES (?, ?, ?)");
      for (const job of jobs) ref.run(job.id, key, Date.now());
      return { jobs, deduplicated: false };
    });
    const result = submit.immediate();
    if (!result.deduplicated) this.scheduleJobs(result.jobs.map(job => job.id));
    return result;
  }

  createInteractive(input: {
    workspace: string; cwd: string; program: string; args: string[]; timeoutMs: number; key: string;
  }): { job: Job; deduplicated: boolean } {
    if (this.config.accessProfile !== "owner") throw new JobError("Interactive processes require the owner profile", "owner_profile_required");
    const command = JSON.stringify([input.program, ...input.args]);
    const create: CreateJobInput = {
      workspace: input.workspace,
      cwd: input.cwd,
      command,
      timeoutMs: input.timeoutMs,
      ownerAccess: true,
      kind: "interactive",
      meta: { program: input.program, args: input.args },
      idemKey: "interactive:" + receiptHash(input.key),
    };
    const result = this.create(create);
    if (result.deduplicated && (result.job.kind !== "interactive" || result.job.command !== command ||
        result.job.cwd !== input.cwd || result.job.timeoutMs !== this.validateCreate(create))) {
      throw new JobError("Start key was used for a different process", "idempotency_conflict");
    }
    return result;
  }

  isStdinOpen(id: string): boolean {
    const input = this.interactive.get(id);
    return Boolean(input && !input.closed && this.get(id)?.status === "running");
  }

  async sendInteractive(id: string, text: string, close: boolean, key: string): Promise<{
    job_id: string; bytes_accepted: number; stdin_closed: boolean; deduplicated: boolean;
  }> {
    if (this.config.accessProfile !== "owner") throw new JobError("Interactive processes require the owner profile", "owner_profile_required");
    const bytes = Buffer.from(text, "utf8");
    if (bytes.length > 8192 || (!bytes.length && !close)) {
      throw new JobError("Send 1 to 8192 UTF-8 bytes, or close stdin", "invalid_arguments");
    }
    const job = this.get(id);
    if (!job || job.kind !== "interactive") throw new JobError("Unknown interactive process", "unknown_interactive_job");
    const receiptKey = "interactive_input:" + receiptHash([id, key]);
    const fingerprint = receiptHash([text, close]);
    const unknown = () => new JobError("Input may have reached the process. Read its output; do not resend with a new key.", "input_outcome_unknown");
    const prior = getKv(this.db, receiptKey);
    if (prior !== null) {
      const receipt = JSON.parse(prior) as ProcessInputReceipt;
      if (receipt.fingerprint !== fingerprint) throw new JobError("Input key was used for different data", "idempotency_conflict");
      if (receipt.state !== "accepted") throw unknown();
      return { job_id: id, bytes_accepted: receipt.bytes, stdin_closed: receipt.closed, deduplicated: true };
    }

    if (job.status === "queued") throw new JobError("Process has not started; poll job_get first", "process_not_ready");
    const state = this.interactive.get(id);
    if (!state || state.closed || job.status !== "running") throw new JobError("Process stdin is closed", "stdin_closed");
    if (state.busy) throw new JobError("An input write is already in progress; poll output before retrying", "stdin_busy");
    const pending: ProcessInputReceipt = { fingerprint, state: "pending", bytes: bytes.length, closed: close };
    if (!claimKv(this.db, receiptKey, JSON.stringify(pending))) throw unknown();

    state.busy = true;
    const operation = (async () => {
      try {
        if (bytes.length && await state.sink.write(bytes) !== bytes.length) throw unknown();
        if (close) {
          state.closed = true;
          await state.sink.end();
        } else {
          await state.sink.flush();
        }
        setKv(this.db, receiptKey, JSON.stringify({ ...pending, state: "accepted" }));
        return true;
      } catch {
        return false;
      } finally {
        state.busy = false;
      }
    })();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const confirmed = await Promise.race([operation, new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), 5000); })]);
      if (!confirmed) throw unknown();
      return { job_id: id, bytes_accepted: bytes.length, stdin_closed: close, deduplicated: false };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private insertQueuedJob(input: CreateJobInput, timeoutMs: number, workflow = false): Job {
    const id = crypto.randomUUID();
    const now = Date.now();
    this.db.run(
      `INSERT INTO jobs (id, workspace, kind, label, command, cwd, status, created_at, idem_key, timeout_ms, meta_json)
       VALUES (?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?)`,
      [
        id,
        input.workspace,
        input.kind ?? "exec",
        input.label ?? null,
        input.command,
        input.cwd,
        now,
        input.idemKey ?? null,
        timeoutMs,
        !workflow && (input.kind ?? "exec") === "exec"
          ? JSON.stringify({ ...input.meta, standalone_version: 1 })
          : input.meta ? JSON.stringify(input.meta) : null,
      ],
    );
    return this.get(id)!;
  }

  private scheduleJobs(ids: string[]): void {
    this.queue.push(...ids);
    queueMicrotask(() => this.pump());
  }

  private pump(): void {
    if (this.stopped || !this.admissionReady) return;
    while (this.running.size < this.config.exec.maxConcurrent && this.queue.length > 0) {
      const id = this.queue.shift()!;
      const job = this.get(id);
      if (!job || job.status !== "queued" || this.running.has(id)) continue;
      if (this.held(id) && (!this.workflowAdmission || job.meta?.workflow_binding !== 1)) continue;
      if (typeof job.meta?.managedGoalId === "string" &&
          !goalAllowsJob(this.config.dataDir, job.meta.managedGoalId, Number(job.meta.managedGoalRevision))) {
        this.cancel(job.id);
        continue;
      }
      void this.run(job);
    }
  }

  private effectiveShell(job: Job): "powershell" | "pwsh" | "cmd" | "bash" | "sh" {
    const requested = job.meta?.shell;
    if (requested === "cmd" || requested === "pwsh" || requested === "powershell" || requested === "bash" || requested === "sh") return requested;
    return this.config.exec.shell;
  }

  private buildCommand(job: Job): string[] {
    if (job.kind === "agent") return [];
    const shell = this.effectiveShell(job);
    if (shell === "bash" || shell === "sh") {
      const path = process.platform === "linux" ? linuxShellPath(shell) : undefined;
      if (!path) throw new JobError(`Configured ${shell} is not available at a standard Linux path`, "shell_unavailable");
      return shell === "bash" ? [path, "--noprofile", "--norc", "-s"] : [path, "-s"];
    }
    if (shell === "cmd") {
      if (process.platform === "linux") throw new JobError("cmd is available only on Windows; select bash or sh", "shell_unavailable");
      return [process.env.COMSPEC ?? "cmd.exe", "/d", "/s", "/c", job.command];
    }
    const exe = shell === "pwsh" ? "pwsh" : "powershell";
    return [exe, "-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", "-"];
  }

  private static childEnv(
    configured: BridgeConfig["exec"]["env"],
    inherited: Readonly<Record<string, string | undefined>> = process.env,
    platform: NodeJS.Platform = process.platform,
  ): Record<string, string> {
    const allow = [
      "PATH", "Path", "SystemRoot", "SYSTEMROOT", "windir", "WINDIR", "TEMP", "TMP",
      "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "HOME", "APPDATA", "LOCALAPPDATA",
      "ProgramData", "ProgramFiles", "ProgramFiles(x86)", "ProgramW6432", "COMSPEC",
      "PATHEXT", "NUMBER_OF_PROCESSORS", "PROCESSOR_ARCHITECTURE", "PSModulePath",
      "USERNAME", "USERDOMAIN",
    ];
    const env: Record<string, string> = {};
    // A Windows child must not receive both PATH and a stale Path. Inherit
    // the first defined spelling, then let the last explicit exec.env alias win.
    const aliases = platform === "win32" ? new Map<string, string>() : undefined;
    function set(key: string, value: string, override: boolean) {
      if (aliases) {
        const name = key.toLowerCase();
        const previous = aliases.get(name);
        if (previous !== undefined) {
          if (!override) return;
          if (previous !== key) delete env[previous];
        }
        aliases.set(name, key);
      }
      env[key] = value;
    }
    for (const key of allow) {
      const value = inherited[key];
      if (value !== undefined) set(key, value, false);
    }
    for (const [key, value] of Object.entries(configured)) set(key, value, true);
    return env;
  }

  private sliceToBytes(text: string, maxBytes: number): { slice: string; bytes: number; truncated: boolean } {
    const total = Buffer.byteLength(text, "utf8");
    if (total <= maxBytes) return { slice: text, bytes: total, truncated: false };
    let lo = 0;
    let hi = text.length;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (Buffer.byteLength(text.slice(0, mid), "utf8") <= maxBytes) lo = mid;
      else hi = mid - 1;
    }
    const slice = text.slice(0, lo);
    return { slice, bytes: Buffer.byteLength(slice, "utf8"), truncated: true };
  }

  private appendOutput(job: Job, stream: "stdout" | "stderr" | "system", text: string): void {
    if (!text) return;
    const limit = this.config.exec.maxOutputBytes;
    const tx = this.db.transaction(() => {
      const current = (this.db.query("SELECT output_bytes, truncated FROM jobs WHERE id = ?").get(job.id) as {
        output_bytes: number;
        truncated: number;
      })!;
      if (current.output_bytes >= limit) {
        if (current.truncated === 0) {
          this.db.run("UPDATE jobs SET truncated = 1 WHERE id = ?", [job.id]);
        }
        return;
      }
      const capped = text.length > CHUNK_LIMIT ? text.slice(0, CHUNK_LIMIT) : text;
      const remaining = Math.max(0, limit - current.output_bytes);
      const { slice: data, bytes, truncated: truncatedNow } = this.sliceToBytes(capped, remaining);
      if (bytes > 0) {
        const seq = Number(
          (this.db.query("SELECT COALESCE(MAX(seq), 0) + 1 AS s FROM job_output WHERE job_id = ?").get(job.id) as {
            s: number;
          }).s,
        );
        this.db.run("INSERT INTO job_output (job_id, seq, stream, data, created_at) VALUES (?, ?, ?, ?, ?)", [
          job.id,
          seq,
          stream,
          data,
          Date.now(),
        ]);
        this.db.run("UPDATE jobs SET output_bytes = output_bytes + ?, truncated = MAX(truncated, ?) WHERE id = ?", [
          bytes,
          truncatedNow ? 1 : 0,
          job.id,
        ]);
      } else if (truncatedNow && current.truncated === 0) {
        this.db.run("UPDATE jobs SET truncated = 1 WHERE id = ?", [job.id]);
      }
      if (truncatedNow) {
        this.appendSystem(job.id, TRUNCATION_MARKER);
      }
    });
    tx();
  }

  private appendSystem(jobId: string, text: string): void {
    const seq = Number(
      (this.db.query("SELECT COALESCE(MAX(seq), 0) + 1 AS s FROM job_output WHERE job_id = ?").get(jobId) as {
        s: number;
      }).s,
    );
    this.db.run("INSERT INTO job_output (job_id, seq, stream, data, created_at) VALUES (?, ?, 'system', ?, ?)", [
      jobId,
      seq,
      text,
      Date.now(),
    ]);
  }

  private stopProcess(jobId: string): void {
    const child = this.activeChildren.get(jobId);
    if (!child) return;
    const { proc, outputAbort } = child;
    try {
      if (process.platform === "linux") {
        // Only signal the group when the leader's kernel start time, group,
        // and session still match the process we spawned. After the leader
        // disappears, abort output instead of guessing at a recycled group.
        if (child.groupLeader && linuxGroupLeader(proc.pid) === child.groupLeader) {
          process.kill(-proc.pid, "SIGKILL");
        }
      } else if (proc.exitCode === null && proc.signalCode === null) {
        if (process.platform !== "win32" ||
            Bun.spawnSync(["taskkill", "/PID", String(proc.pid), "/T", "/F"], {
              stdout: "ignore", stderr: "ignore",
            }).exitCode !== 0) {
          proc.kill("SIGKILL");
        }
      }
    } catch {
      // A failed group signal is not permission to try a bare numeric PID.
      if (process.platform !== "linux" && proc.exitCode === null && proc.signalCode === null) {
        try { proc.kill("SIGKILL"); } catch { /* already gone */ }
      }
    } finally {
      // A process which deliberately left the Linux group might still hold a
      // pipe open. Do not let it keep the gateway job or shutdown pending.
      if (process.platform === "linux") outputAbort.abort();
    }
  }

  private async waitForLinuxExit(proc: ReturnType<typeof Bun.spawn>, signal: AbortSignal): Promise<number | null> {
    // Stop/timeout can no longer block the job on an unverifiable process.
    // A null result means an exit status could not be collected.
    let timer: ReturnType<typeof setTimeout> | undefined;
    let abort: () => void = () => {};
    const abandon = new Promise<null>(resolve => {
      abort = () => { timer = setTimeout(() => resolve(null), 500); };
      if (signal.aborted) abort();
      else signal.addEventListener("abort", abort, { once: true });
    });
    try {
      return await Promise.race([proc.exited, abandon]);
    } finally {
      if (timer) clearTimeout(timer);
      signal.removeEventListener("abort", abort);
    }
  }

  private async run(job: Job): Promise<void> {
    this.running.add(job.id);
    let timeoutHit = false;
    let effectiveTimeout=job.timeoutMs;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let proc: ReturnType<typeof Bun.spawn> | null = null;
    try {
      const guard = job.meta?.workflow_binding === 1 ? await this.workflowAdmission?.(job) : undefined;
      if (this.stopped || this.cancelled.has(job.id)) return;
      const claimed = this.db.transaction(() => {
        if (this.get(job.id)?.status !== "queued") return false;
        if (guard) {
          effectiveTimeout = Math.min(effectiveTimeout, guard());
          if (effectiveTimeout <= 0) throw new JobError("Workflow deadline expired before spawn", "job_timed_out");
        } else if (this.held(job.id)) return false;
        return this.db.run("UPDATE jobs SET status='running',started_at=? WHERE id=? AND status='queued' " +
          "AND started_at IS NULL AND ended_at IS NULL AND pid IS NULL", [Date.now(), job.id]).changes === 1;
      }).immediate();
      if (!claimed) return;
      this.log("job.start",`${job.id} ${job.kind} ${job.workspace}`);
      const argv = job.kind === "agent" ? this.agentArgv(job)
        : job.kind === "interactive" ? this.interactiveArgv(job) : this.buildCommand(job);
      if (argv.length === 0) throw new JobError("empty command", "empty_command");

      const env = JobEngine.childEnv(this.config.exec.env);
      if (job.kind === "exec" && (this.config.exec.shell === "bash" || this.config.exec.shell === "sh")) {
        // Do not run implicit shell startup files as part of a requested job.
        delete env.BASH_ENV;
        delete env.ENV;
      }
      const outputAbort = new AbortController();
      proc = Bun.spawn({
        cmd: argv,
        cwd: job.cwd,
        env,
        detached: process.platform === "linux",
        stdin: job.kind === "agent" ? "ignore" : "pipe",
        stdout: "pipe",
        stderr: "pipe",
        windowsHide: true,
      });
      this.activeChildren.set(job.id, {
        proc,
        outputAbort,
        groupLeader: process.platform === "linux" ? linuxGroupLeader(proc.pid) : undefined,
      });
      this.db.run("UPDATE jobs SET pid = ? WHERE id = ?", [proc.pid, job.id]);
      if (this.cancelled.has(job.id) || this.stopped) {
        this.stopProcess(job.id);
      }

      if (job.kind === "interactive") {
        if (!proc.stdin || typeof proc.stdin === "number") throw new JobError("Interactive stdin pipe unavailable", "stdin_closed");
        this.interactive.set(job.id, { sink: proc.stdin, closed: false, busy: false });
      } else if (job.kind !== "agent" && proc.stdin && typeof proc.stdin !== "number") {
        if (this.effectiveShell(job) !== "cmd") {
          proc.stdin.write(job.command);
        }
        proc.stdin.end();
      }

      timer = setTimeout(() => {
        timeoutHit = true;
        this.stopProcess(job.id);
      }, effectiveTimeout);

      const out = typeof proc.stdout === "object" && proc.stdout ? proc.stdout : null;
      const err = typeof proc.stderr === "object" && proc.stderr ? proc.stderr : null;
      await Promise.all([
        out ? this.pipe(out, job, "stdout", outputAbort.signal) : Promise.resolve(),
        err ? this.pipe(err, job, "stderr", outputAbort.signal) : Promise.resolve(),
      ]);
      const code = process.platform === "linux"
        ? await this.waitForLinuxExit(proc, outputAbort.signal)
        : await proc.exited;
      if (timer) clearTimeout(timer);

      const endedAt = Date.now();
      if (this.cancelled.has(job.id)) {
        this.db.run("UPDATE jobs SET exit_code = ? WHERE id = ? AND status = 'cancelled'", [code, job.id]);
      } else if (this.stopped) {
        this.db.run(
          "UPDATE jobs SET status = 'interrupted', exit_code = ?, ended_at = ?, error = COALESCE(error, 'gateway stopped while the job was running') WHERE id = ?",
          [code, endedAt, job.id],
        );
      } else if (timeoutHit) {
        this.db.run("UPDATE jobs SET status = 'timed_out', exit_code = ?, ended_at = ?, error = ? WHERE id = ?", [
          code,
          endedAt,
          `timed out after ${effectiveTimeout} ms`,
          job.id,
        ]);
      } else {
        const status: JobStatus = code === 0 ? "succeeded" : "failed";
        this.db.run("UPDATE jobs SET status = ?, exit_code = ?, ended_at = ? WHERE id = ?", [
          status,
          code,
          endedAt,
          job.id,
        ]);
      }
    } catch (error) {
      if (proc) this.stopProcess(job.id);
      if (!proc && error instanceof Error && "code" in error && error.code === "recovery_requires_reconciliation") return;
      if (!this.cancelled.has(job.id) && !["cancelled", "interrupted"].includes(this.get(job.id)?.status ?? "")) {
        const message = error instanceof Error ? error.message : String(error);
        this.appendSystem(job.id, `\n[gateway error] ${message}\n`);
        this.db.run("UPDATE jobs SET status = 'failed', ended_at = ?, error = ? WHERE id = ?", [
          Date.now(),
          message,
          job.id,
        ]);
      }
    } finally {
      if (timer) clearTimeout(timer);
      this.activeChildren.delete(job.id);
      this.interactive.delete(job.id);
      this.running.delete(job.id);
      this.cancelled.delete(job.id);
      const finished = this.get(job.id);
      if (finished && finished.status !== "queued" && finished.status !== "running") {
        appendAudit(this.db, {
          ts: Date.now(),
          event: "job.finish",
          tool: finished.kind,
          workspace: finished.workspace,
          ok: finished.status === "succeeded",
          durationMs: finished.endedAt ? finished.endedAt - (finished.startedAt ?? finished.endedAt) : undefined,
          detail: `${finished.id} ${finished.status} exit=${finished.exitCode ?? "-"}`,
        });
        this.log("job.finish", `${finished.id} ${finished.status}`);
      }
      this.notifyWaiters(job.id);
      if (finished && finished.status !== "queued" && finished.status !== "running") {
        this.notifyCompletion(finished);
      }
      this.pump();
    }
  }

  private interactiveArgv(job: Job): string[] {
    const program = job.meta?.program;
    const args = job.meta?.args;
    if (typeof program !== "string" || !Array.isArray(args) || args.some(arg => typeof arg !== "string")) {
      throw new JobError("Interactive process metadata is invalid", "invalid_arguments");
    }
    return [program, ...args];
  }

  private agentArgv(job: Job): string[] {
    const agentName = String(job.meta?.agent ?? "");
    const agent = this.config.agents[agentName];
    if (!agent) throw new JobError(`unknown agent: ${agentName}`, "unknown_agent");
    const prompt = String(job.meta?.prompt ?? "");
    return [agent.command, ...agent.args.map((a) => a.replaceAll("{prompt}", () => prompt))];
  }

  private async pipe(
    stream: ReadableStream<Uint8Array>, job: Job, kind: "stdout" | "stderr", signal: AbortSignal,
  ): Promise<void> {
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    const abortRead = () => { void reader.cancel().catch(() => {}); };
    if (signal.aborted) abortRead();
    else signal.addEventListener("abort", abortRead, { once: true });
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        const text = decoder.decode(value, { stream: true });
        if (text) this.appendOutput(job, kind, text);
      }
      const tail = decoder.decode();
      if (tail) this.appendOutput(job, kind, tail);
    } catch {
      /* stream closed */
    } finally {
      signal.removeEventListener("abort", abortRead);
      reader.releaseLock();
    }
  }

  async waitFor(id: string, ms: number): Promise<Job> {
    const clampedMs = Math.max(0, Math.min(ms, 120_000));
    let job = this.get(id);
    if (!job) throw new JobError(`unknown job: ${id}`, "unknown_job");
    if (clampedMs === 0 || (job.status !== "queued" && job.status !== "running")) return job;

    await new Promise<void>((resolve) => {
      let set = this.waiters.get(id);
      if (!set) {
        set = new Set();
        this.waiters.set(id, set);
      }
      const done = () => {
        if (timer) clearTimeout(timer);
        set?.delete(done);
        if (set && set.size === 0) this.waiters.delete(id);
        resolve();
      };
      const timer = setTimeout(done, clampedMs);
      set.add(done);
      // Re-check after registering in case the job transitioned concurrently.
      const latest = this.get(id);
      if (!latest || (latest.status !== "queued" && latest.status !== "running")) done();
    });
    return this.get(id)!;
  }

  output(id: string, sinceSeq = 0, maxBytes = 48_000): OutputPage {
    const job = this.get(id);
    if (!job) throw new JobError(`unknown job: ${id}`, "unknown_job");
    const rows = this.db
      .query("SELECT seq, stream, data FROM job_output WHERE job_id = ? AND seq > ? ORDER BY seq LIMIT 200")
      .all(id, sinceSeq) as Array<{ seq: number; stream: string; data: string }>;
    const chunks: OutputPage["chunks"] = [];
    let bytes = 0;
    let nextSeq = sinceSeq;
    for (const row of rows) {
      const size = Buffer.byteLength(row.data, "utf8");
      if (bytes + size > maxBytes && chunks.length > 0) break;
      chunks.push({ seq: row.seq, stream: row.stream as "stdout", data: row.data });
      bytes += size;
      nextSeq = row.seq;
    }
    const remaining = this.db
      .query("SELECT COUNT(*) AS c FROM job_output WHERE job_id = ? AND seq > ?")
      .get(id, nextSeq) as { c: number };
    return {
      jobId: id,
      status: job.status,
      chunks,
      nextSeq,
      outputBytes: job.outputBytes,
      truncated: job.truncated,
      hasMore: remaining.c > 0,
    };
  }

  cancel(id: string): Job {
    const job = this.get(id);
    if (!job) throw new JobError(`unknown job: ${id}`, "unknown_job");
    if (job.status === "queued") {
      this.queue = this.queue.filter((q) => q !== id);
      this.db.run("UPDATE jobs SET status = 'cancelled', ended_at = ?, error = 'cancelled by request' WHERE id = ?", [
        Date.now(),
        id,
      ]);
      this.notifyWaiters(id);
      // A queued job has no run() finally to close its workflow step.
      if (!this.running.has(id) && job.meta?.workflow_binding === 1) this.notifyCompletion(this.get(id)!);
    } else if (job.status === "running") {
      this.cancelled.add(id);
      this.stopProcess(id);
      this.db.run("UPDATE jobs SET status = 'cancelled', ended_at = ?, error = 'cancelled by request' WHERE id = ?", [
        Date.now(),
        id,
      ]);
      this.notifyWaiters(id);
    }
    return this.get(id)!;
  }

  /**
   * Delete expired terminal jobs/output and old audit rows, then cap total job
   * count. Queued and running jobs are never deleted. Jobs carrying an
   * idempotency key are retained as retry anchors: deleting one would let a
   * later retry with the same key execute a second time. Returns affected rows.
   */
  prune(now = Date.now()): { jobs: number; audit: number } {
    if (!this.admissionReady) throw new JobError("Startup reconciliation is incomplete", "recovery_requires_reconciliation");
    const { jobMaxAgeDays, jobMaxCount, auditMaxAgeDays } = this.config.retention;
    const terminal = "status NOT IN ('queued','running')";
    // Batch children may lack their own idem_key. The batch receipt is still
    // a durable replay anchor; preserve its job IDs too. job_receipt_refs is
    // backfilled from legacy kv receipts and indexed by job id.
    const anchored = `(idem_key IS NOT NULL OR EXISTS (SELECT 1 FROM job_receipt_refs AS r WHERE r.job_id = jobs.id)
      OR ${WORKFLOW_HOLD_SQL})`;
    const prunableTerminal = `${terminal} AND NOT ${anchored}`;
    const jobCutoff = now - jobMaxAgeDays * 86_400_000;
    const auditCutoff = now - auditMaxAgeDays * 86_400_000;
    // Reconcile any receipt written outside createExecBatch (legacy/imported
    // databases) before deciding what is anchored. INSERT OR IGNORE keeps this
    // cheap when the index is already current.
    this.db.exec(`
      INSERT OR IGNORE INTO job_receipt_refs (job_id, receipt_key, created_at)
      SELECT member.value, kv.key, 0
      FROM kv JOIN json_each(CASE WHEN json_valid(kv.value) THEN json_extract(kv.value, '$.ids') ELSE NULL END) AS member
      WHERE kv.key LIKE 'exec_batch:%' AND member.value IS NOT NULL;
    `);
    const active = (this.db.query(
      "SELECT COUNT(*) AS n FROM jobs WHERE status IN ('queued','running')",
    ).get() as { n: number }).n;
    const anchorCount = (this.db.query(`SELECT COUNT(*) AS n FROM jobs WHERE ${terminal} AND ${anchored}`).get() as {n:number}).n;
    const terminalKeep = Math.max(0, jobMaxCount - active - anchorCount);
    const transaction = this.db.transaction(() => {
      this.db.run(
        `DELETE FROM job_output WHERE job_id IN (SELECT id FROM jobs WHERE ${prunableTerminal} AND COALESCE(ended_at, created_at) < ?)`,
        [jobCutoff],
      );
      const expired = this.db.run(
        `DELETE FROM jobs WHERE ${prunableTerminal} AND COALESCE(ended_at, created_at) < ?`,
        [jobCutoff],
      ).changes;
      const keep = "SELECT id FROM jobs WHERE " + prunableTerminal + " ORDER BY created_at DESC LIMIT ?";
      this.db.run(
        `DELETE FROM job_output WHERE job_id IN (SELECT id FROM jobs WHERE ${prunableTerminal} AND id NOT IN (${keep}))`,
        [terminalKeep],
      );
      const overflow = this.db.run(
        `DELETE FROM jobs WHERE ${prunableTerminal} AND id NOT IN (${keep})`,
        [terminalKeep],
      ).changes;
      // Expire bulky output separately; keep terminal job receipts and IDs so
      // old requests cannot execute again. Mark the retained status as truncated.
      const expiredAnchors = `${terminal} AND ${anchored} AND NOT ${WORKFLOW_HOLD_SQL} AND COALESCE(ended_at, created_at) < ?`;
      this.db.run(`UPDATE jobs SET truncated = 1 WHERE ${expiredAnchors} AND EXISTS (SELECT 1 FROM job_output WHERE job_id = jobs.id)`, [jobCutoff]);
      this.db.run(`DELETE FROM job_output WHERE job_id IN (SELECT id FROM jobs WHERE ${expiredAnchors})`, [jobCutoff]);
      const audit = this.db.run("DELETE FROM audit WHERE ts < ?", [auditCutoff]).changes;
      this.db.run("DELETE FROM job_receipt_refs WHERE job_id NOT IN (SELECT id FROM jobs)");
      return { jobs: expired + overflow, audit };
    });
    const result = transaction();
    this.db.run("PRAGMA optimize");
    return result;
  }

  /** Opt-in storage compaction; rewrites the database and needs free disk space. */
  compact(): void {
    this.db.exec("VACUUM");
  }

  shutdown(): void {
    this.stopped = true;
    for (const id of this.activeChildren.keys()) this.stopProcess(id);
  }

  /** Wait for in-memory runners to settle before closing their database. */
  async waitUntilIdle(timeoutMs: number): Promise<boolean> {
    const deadline = performance.now() + timeoutMs;
    while (this.running.size > 0 && performance.now() < deadline) await Bun.sleep(10);
    return this.running.size === 0;
  }

  /** Local owner diagnostics only. Scheduler occupancy, not proof of OS liveness. */
  rosterRunning(db: Database, config: BridgeConfig): readonly string[] | null {
    if (this.db !== db || this.config !== config || !this.admissionReady || this.stopped ||
        this.running.size > 64 || this.running.size > this.config.exec.maxConcurrent) return null;
    return [...this.running];
  }

  stats(): { running: number; queued: number } {
    return { running: this.running.size, queued: this.queue.length };
  }
}

/** Coarse phase timings derived from persisted job timestamps. */
export function jobTimings(job: Job, firstOutputAt: number | null = null, now = Date.now()) {
  const started = job.startedAt;
  const ended = job.endedAt;
  return {
    queue_ms: started ? Math.max(0, started - job.createdAt) : null,
    run_ms: started && ended ? Math.max(0, ended - started) : null,
    first_output_ms: started && firstOutputAt ? Math.max(0, firstOutputAt - started) : null,
    total_ms: Math.max(0, (ended ?? now) - job.createdAt),
  };
}

export function jobSummary(job: Job): string {
  const seconds = job.endedAt && job.startedAt ? ((job.endedAt - job.startedAt) / 1000).toFixed(1) : null;
  return [
    `job ${job.id}`,
    `status=${job.status}`,
    job.exitCode !== null ? `exit=${job.exitCode}` : null,
    seconds ? `duration=${seconds}s` : null,
    `output=${job.outputBytes}B${job.truncated ? " (truncated)" : ""}`,
    job.error ? `error=${job.error}` : null,
  ]
    .filter(Boolean)
    .join(" ");
}
