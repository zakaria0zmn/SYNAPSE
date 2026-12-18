import { createHash, randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { isAbsolute } from "node:path";
import type { Database } from "bun:sqlite";
import { assertArtifactReference } from "../artifacts/manifest.ts";
import type { Principal } from "../auth/types.ts";
import type { BridgeConfig } from "../config.ts";
import { workflowBindingReceipt, workflowJobOwner, WORKFLOW_HOLD_SQL, type Job, type JobEngine } from "../jobs/engine.ts";
import {
  assertExecAllowed,
  errorPayload,
  resolveToolCwd,
  ToolError,
  type ToolContext,
  type ToolDef,
  type ToolResult,
} from "../tools/types.ts";
import {
  MAX_ACTIVE_STEPS,
  MAX_ACTIVE_WORKFLOWS,
  MAX_STEP_RESULT_BYTES,
  WORKFLOW_OPS,
  allowsReference,
  ancestorsOf,
  resolveReference,
  substituteReferences,
  validateDefinitionsOrThrow,
  validateWorkflow,
  type StepReference,
  type StepStatus,
  type StepVerification,
  type WorkflowDefinition,
  type WorkflowOp,
  type WorkflowStatus,
  type WorkflowStep,
} from "./spec.ts";

export interface AuthRevalidator {
  isPrincipalActive(principal: Principal, requiredScope?: string): Promise<boolean>;
}

export interface WorkflowEngineDeps {
  tools: Map<string, ToolDef>;
  dispatch: (name: string, args: Record<string, unknown>, ctx: ToolContext) => Promise<ToolResult>;
  auth?: AuthRevalidator;
  log?: (event: string, detail?: string) => void;
  /** Test-only seam for process-crash qualification; never passed by the CLI. */
  fault?: (point: string) => void | Promise<void>;
}

interface WorkflowRow {
  id: string;
  owner_sub: string;
  access_profile: string;
  scopes_json: string;
  token_id: string | null;
  client_id: string | null;
  token_kind: string;
  workspace: string | null;
  workspace_root: string | null;
  cwd_input: string | null;
  display_name: string;
  fingerprint: string;
  definition_json: string;
  status: WorkflowStatus;
  failure_policy: string;
  deadline_at: number | null;
  created_at: number;
  updated_at: number;
  started_at: number | null;
  ended_at: number | null;
  cancel_requested_at: number | null;
  idem_hash: string;
  meta_json: string | null;
}

interface StepRow {
  workflow_id: string;
  step_id: string;
  op: WorkflowOp;
  args_json: string;
  depends_json: string;
  verify_json: string;
  retry_json: string;
  timeout_ms: number | null;
  status: StepStatus;
  attempt: number;
  job_id: string | null;
  result_json: string | null;
  error_json: string | null;
  cancel_requested: number;
  deadline_at: number | null;
  started_at: number | null;
  ended_at: number | null;
  updated_at: number;
}

interface ResumeRead {
  step: StepRow;
  state: "unclaimed" | "claimed" | "failed" | "open";
  evidence: string;
}

interface EventRow {
  seq: number;
  kind: string;
  step_id: string | null;
  detail_json: string | null;
  created_at: number;
}

export interface WorkflowView {
  id: string;
  status: WorkflowStatus;
  display_name: string;
  fingerprint: string;
  created_at: string;
  updated_at: string;
  deadline_at: string | null;
  steps: {
    total: number;
    succeeded: number;
    running: number;
    pending: number;
    failed: number;
    blocked: number;
    interrupted: number;
    unknown: number;
  };
  step_detail: Array<{
    id: string;
    op: WorkflowOp;
    status: StepStatus;
    attempt: number;
    job_id: string | null;
    depends_on: string[];
    error: Record<string, unknown> | null;
    result: Record<string, unknown> | null;
  }>;
  events: Array<{ seq: number; kind: string; step_id: string | null; created_at: string; detail: Record<string, unknown> | null }>;
  recovery: string[];
  state_invalid?: boolean;
  truncated?: boolean;
  omitted_step_ids?: string[];
  omitted_event_seqs?: number[];
}

class ArtifactReceiptConflict extends ToolError {
  constructor(readonly stepId: string) {
    super("Completed artifact evidence requires reconciliation", "recovery_requires_reconciliation");
  }
}

// This error is constructed only while the tool has definitely not been called.
class UndispatchedDeadline extends ToolError {
  constructor(row: WorkflowRow) {
    super("Deadline expired before tool dispatch", row.deadline_at !== null && Date.now() >= row.deadline_at
      ? "workflow_deadline_exceeded" : "step_deadline_exceeded");
  }
}

function nowIso(value: number | null): string | null {
  return value === null ? null : new Date(value).toISOString();
}

function parseJson<T>(value: string | null, fallback: T): T {
  if (!value) return fallback;
  try { return JSON.parse(value) as T; } catch { return fallback; }
}

function stateInvalid(detail: string): never {
  throw new ToolError(`Workflow persistence is invalid (${detail}); reconciliation is required`, "workflow_state_invalid");
}

function parseStrictJson<T>(value: string | null, label: string): T {
  if (value === null || value === "") stateInvalid(label);
  try { return JSON.parse(value) as T; } catch { return stateInvalid(label); }
}

function parseObject(value: string | null, label: string): Record<string, unknown> | null {
  if (value === null || value === "") return null;
  const parsed = parseStrictJson<unknown>(value, label);
  if (parsed === null) return null;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return stateInvalid(label);
  return parsed as Record<string, unknown>;
}

function boundedJson(value: unknown, limit = MAX_STEP_RESULT_BYTES): { text: string; truncated: boolean } {
  const text = JSON.stringify(value);
  if (Buffer.byteLength(text) <= limit) return { text, truncated: false };
  // The JSON wrapper can expand escaped quotes and control characters. Bound
  // the serialized envelope, not just the unescaped preview.
  const bytes = Buffer.from(text);
  let low = 0, high = Math.min(bytes.length, limit), best = JSON.stringify({truncated:true,preview:""});
  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    let end = mid;
    while (end > 0 && end < bytes.length && (bytes[end]! & 0xc0) === 0x80) end--;
    const candidate = JSON.stringify({truncated:true,preview:bytes.subarray(0,end).toString("utf8")});
    if (Buffer.byteLength(candidate) <= limit) { best=candidate; low=mid+1; }
    else high=mid-1;
  }
  return {text:best,truncated:true};
}

function truncateUtf8(text: string, limit: number): string {
  let bytes = 0;
  let out = "";
  for (const char of text) {
    const size = Buffer.byteLength(char);
    if (bytes + size > limit) break;
    out += char;
    bytes += size;
  }
  return out;
}

export class WorkflowEngine {
  private readonly log: (event: string, detail?: string) => void;
  private readonly pumping = new Set<string>();
  private readonly pumpRequested = new Set<string>();
  private readonly resuming = new Set<string>();
  private readonly auth?: AuthRevalidator;
  private closed = false;
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();

  constructor(
    private readonly db: Database,
    private readonly config: BridgeConfig,
    private readonly jobs: JobEngine,
    private readonly deps: WorkflowEngineDeps,
  ) {
    this.log = deps.log ?? (() => {});
    this.auth = deps.auth;
    jobs.setWorkflowAdmission(job=>this.admitJob(job));
    jobs.onComplete(job => {
      if (this.closed) return;
      void this.onJobComplete(job).catch(error => this.log("workflow.job.error", error instanceof Error ? error.message : String(error)));
    });
    this.recover(); // Startup failure must close admission, not be logged and ignored.
  }

  /** Stops timers and background writes before the database is closed. */
  shutdown(): void {
    this.closed = true;
    this.pumpRequested.clear();
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
  }

  private requiresReconciliation(): never {
    throw new ToolError("Workflow dispatch evidence requires reconciliation", "recovery_requires_reconciliation");
  }

  // Do not infer provenance from a schema version. Only the writer of this
  // exact attempt can record its receipt. This detects drift, not a hostile DB.
  private identity(row: WorkflowRow): string {
    return JSON.stringify([row.id, row.owner_sub, row.access_profile, row.scopes_json, row.token_id,
      row.client_id, row.token_kind, row.workspace, row.workspace_root, row.cwd_input, row.meta_json,
      row.definition_json, row.fingerprint, row.failure_policy, row.deadline_at, row.created_at]);
  }

  private ownedActiveJobs(workflowId: string): string[] {
    const jobs = this.db.query(`SELECT id FROM jobs WHERE status IN ('queued','running') AND ${WORKFLOW_HOLD_SQL}`)
      .all() as {id:string}[];
    return jobs.filter(job => workflowJobOwner(this.db,job.id) === workflowId).map(job => job.id);
  }

  // null excludes only unbound attempt rows, never a job or its provenance.
  private hasDispatchEvidence(row: WorkflowRow, step: Pick<StepRow, "step_id">, exceptJob: string | null = ""): boolean {
    const label = "workflow:" + row.id + ":" + step.step_id;
    return !!this.db.query(`SELECT 1 FROM workflow_job_refs WHERE workflow_id=? AND step_id=? AND job_id<>?
      UNION ALL SELECT 1 FROM workflow_attempts WHERE workflow_id=? AND step_id=? AND job_id IS NOT ?
      UNION ALL SELECT 1 FROM jobs WHERE id<>? AND (
        label=? OR idem_key=? OR CASE WHEN json_valid(meta_json) THEN
        json_extract(meta_json,'$.workflow_id')=? AND json_extract(meta_json,'$.step_id')=? END)
      LIMIT 1`).get(row.id,step.step_id,exceptJob ?? "",row.id,step.step_id,exceptJob,exceptJob ?? "",label,label+":1",row.id,step.step_id);
  }

  private assertNeverDispatched(row: WorkflowRow, step: StepRow): void {
    if (step.attempt !== 0 || step.started_at !== null || step.deadline_at !== null || step.ended_at !== null ||
        step.job_id !== null || step.cancel_requested || step.error_json !== null || step.result_json !== null ||
        !["pending","ready","interrupted"].includes(step.status) ||
        // A partial legacy history may retain only an adoption, verification or terminal event.
        this.db.query("SELECT 1 FROM workflow_events WHERE workflow_id=? AND step_id=? LIMIT 1")
          .get(row.id, step.step_id) || this.hasDispatchEvidence(row,step)) this.requiresReconciliation();
  }

  private assertBinding(row: WorkflowRow, step: StepRow, job: Job | null): asserts job is Job {
    const done = step.status === "succeeded";
    if (!job || step.op !== "exec" || step.job_id !== job.id || step.attempt !== 1 ||
        !["running","interrupted","succeeded"].includes(step.status) || step.error_json !== null ||
        job.meta?.workflow_binding !== 1 || job.meta.step_id !== step.step_id || !step.started_at || !step.deadline_at ||
        workflowJobOwner(this.db,job.id) !== row.id || this.hasDispatchEvidence(row,step,job.id)) this.requiresReconciliation();
    if (done) {
      let result;
      try { result = JSON.parse(step.result_json ?? "null"); } catch { this.requiresReconciliation(); }
      if (!step.ended_at || job.status !== "succeeded" || result?.job_id !== job.id ||
          result.status !== "succeeded" || result.exit_code !== 0) this.requiresReconciliation();
    } else if (step.result_json !== null || step.ended_at !== null) this.requiresReconciliation();
    const linked = this.db.query(`SELECT 1 FROM workflow_attempts WHERE workflow_id=? AND step_id=? AND attempt=?
        AND job_id=? AND status=? AND (ended_at IS NOT NULL)=? AND error_json IS NULL AND started_at=?
        AND (status='succeeded' OR result_json IS NULL)`)
      .get(row.id,step.step_id,step.attempt,job.id,done ? "succeeded" : "running",done ? 1 : 0,step.started_at);
    const events = this.db.query("SELECT count(*) AS n FROM workflow_events WHERE workflow_id=? AND step_id=? AND kind='step.dispatched'")
      .get(row.id,step.step_id) as {n:number};
    if (!linked || events.n !== 1 ||
        (job.status === "queued" && (job.startedAt !== null || job.endedAt !== null || job.pid !== null ||
          job.exitCode !== null || job.error !== null || job.outputBytes !== 0 || job.truncated ||
          this.db.query("SELECT 1 FROM job_output WHERE job_id=? LIMIT 1").get(job.id))) ||
        (job.status === "succeeded" && (job.exitCode !== 0 || !job.startedAt || !job.endedAt || job.endedAt < job.startedAt))) {
      this.requiresReconciliation();
    }
  }

  private assertArtifactReceipt(row: WorkflowRow, step: StepRow): void {
    // Success writes the envelope on the step, not on the attempt. The two
    // timestamps are sampled separately. Never rebuild history from the live file.
    const receipt = this.db.query(`SELECT 1 FROM workflow_attempts a WHERE a.workflow_id=? AND a.step_id=?
      AND a.attempt=1 AND a.job_id IS NULL AND a.status='succeeded' AND a.result_json IS NULL AND a.error_json IS NULL
      AND a.started_at BETWEEN ? AND ? AND a.ended_at BETWEEN ? AND ?
      AND NOT EXISTS(SELECT 1 FROM workflow_attempts b WHERE b.workflow_id=a.workflow_id AND b.step_id=a.step_id AND b.attempt<>1)`)
      .get(row.id, step.step_id, step.started_at, step.ended_at, step.updated_at, Date.now());
    const artifact = parseJson<{ artifact?: Record<string, unknown> } | null>(step.result_json, null)?.artifact;
    const args = parseJson<Record<string, unknown>>(step.args_json, {});
    const expected = (value: unknown) => {
      if (typeof value !== "object" || !value) return value;
      const ref = value as StepReference;
      const source = this.db.query("SELECT result_json FROM workflow_steps WHERE workflow_id=? AND step_id=? AND status='succeeded'")
        .get(row.id, ref.step) as Pick<StepRow, "result_json"> | null;
      const result = parseJson<Record<string, unknown> | null>(source?.result_json ?? null, null);
      return resolveReference(result?.artifact ?? result, ref.field);
    };
    const verified = artifact?.verification_status === "verified";
    const hash = expected(args.expected_sha256);
    if (!receipt || step.attempt !== 1 || step.job_id !== null || step.cancel_requested || step.error_json !== null ||
        !step.started_at || step.started_at < row.created_at || !step.ended_at || step.updated_at < step.ended_at ||
        !step.deadline_at || step.started_at >= step.deadline_at || this.hasDispatchEvidence(row, step, null) ||
        !artifact || typeof artifact.artifact_id !== "string" || !/^art_[0-9a-f]{24}$/.test(artifact.artifact_id) ||
        typeof artifact.source_path !== "string" || !artifact.source_path ||
        typeof artifact.version_token !== "string" || !/^[0-9a-f]{64}$/.test(artifact.version_token) ||
        (verified ? typeof artifact.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(artifact.sha256)
          : artifact.verification_status !== "unverified" || artifact.sha256 !== null) ||
        (step.op === "artifact_verify" && (!verified || artifact.artifact_id !== expected(args.artifact_id))) ||
        (args.expected_sha256 !== undefined && (typeof hash !== "string" || artifact.sha256 !== hash.toLowerCase())) ||
        (args.verify === true && !verified)) throw new ArtifactReceiptConflict(step.step_id);
  }

  // Only resume may replace a read attempt. Until then cancellation/expiry
  // must still own it. Check the exact pre-recovery pair recorded before the
  // step's original running/dispatching status was replaced by interrupted.
  private readProof(row: WorkflowRow, step: StepRow): ResumeRead {
    if (!WORKFLOW_OPS[step.op].readOnly) this.requiresReconciliation();
    const key = [row.id, step.step_id, step.attempt];
    if (!Number.isSafeInteger(step.attempt) || step.attempt < 0 || this.db.query(`SELECT 1 FROM workflow_attempts
      WHERE workflow_id=? AND step_id=? AND (attempt>? OR (attempt<? AND (status<>'failed' OR ended_at IS NULL)))`)
      .get(...key, step.attempt)) this.requiresReconciliation();
    const attempt = this.db.query("SELECT * FROM workflow_attempts WHERE workflow_id=? AND step_id=? AND attempt=?")
      .get(...key) as Pick<StepRow, "status" | "started_at" | "ended_at" | "error_json" | "result_json" | "job_id"> | null;
    const [restart, event, dispatch] = this.db.query(`SELECT seq,kind,detail_json,created_at FROM workflow_events WHERE workflow_id=?
      AND (step_id=? OR kind='workflow.interrupted') ORDER BY seq DESC LIMIT 3`)
      .all(row.id, step.step_id) as Omit<EventRow, "step_id">[];
    if (step.cancel_requested || step.job_id !== null || step.ended_at !== null || step.result_json !== null ||
        this.hasDispatchEvidence(row, step, null)) this.requiresReconciliation();
    // A receipt can appear, reopen, or change without changing its classification
    // while resume is awaiting other verifications or authorization.
    const evidence = JSON.stringify([step.started_at, step.deadline_at, attempt, restart, event, dispatch]);
    if (!step.attempt) {
      if (attempt) this.requiresReconciliation();
      return { step, state: "unclaimed", evidence };
    }
    if (restart?.kind !== "workflow.interrupted") this.requiresReconciliation();
    // A claim alone is not a receipt. An ordinary retry may already be closed.
    if (!attempt) {
      if (event && parseJson<{ attempt?: number } | null>(event.detail_json, null)?.attempt === step.attempt)
        this.requiresReconciliation();
      return { step, state: "claimed", evidence };
    }
    if (event?.kind !== "step.interrupted" && attempt.status === "failed" && attempt.ended_at !== null &&
        attempt.error_json !== null && attempt.result_json === null) return { step, state: "failed", evidence };
    if (!["dispatching","running"].includes(attempt.status) || attempt.ended_at !== null ||
        !attempt.started_at || attempt.started_at > Date.now() || (step.attempt === 1 && step.error_json !== null) ||
        attempt.result_json !== null || attempt.error_json !== null || event?.kind !== "step.interrupted" ||
        event.detail_json !== JSON.stringify({ op: step.op, attempt: step.attempt, status: attempt.status,
          started_at: attempt.started_at, step_start: step.started_at, deadline_at: step.deadline_at, interrupted_at: row.updated_at }) ||
        dispatch?.kind !== "step.dispatched" || dispatch.detail_json !== JSON.stringify({attempt:step.attempt, op:step.op}))
      this.requiresReconciliation();
    return { step, state: "open", evidence };
  }

  private preflightResume(row: WorkflowRow, steps: StepRow[], definition: WorkflowDefinition): ResumeRead[] {
    const reads: ResumeRead[] = [];
    const index = new Map(definition.steps.map(item => [item.id, item]));
    const required = new Set(steps.filter(s => !["succeeded", "failed", "blocked", "cancelled"].includes(s.status))
      .flatMap(s => [...ancestorsOf(index, s.step_id)]));
    // Preflight the whole DAG. Never certify an earlier step then discover a
    // conflicting, unknown or partially bound later mutation.
    for (const step of steps) {
      if (step.status === "unknown" || this.db.query("SELECT 1 FROM workflow_attempts WHERE workflow_id=? AND step_id=? AND status='unknown'")
        .get(row.id, step.step_id)) this.requiresReconciliation();
      if (step.status === "succeeded" && required.has(step.step_id) &&
          (step.op === "artifact_register" || step.op === "artifact_verify")) this.assertArtifactReceipt(row, step);
      if (step.status === "succeeded" && step.op === "exec") {
        this.assertBinding(row,step,step.job_id ? this.jobs.get(step.job_id) : null);
      }
      if (["succeeded","failed","blocked","cancelled"].includes(step.status)) continue;
      if (step.job_id !== null) {
        const job = this.jobs.get(step.job_id);
        this.assertBinding(row,step,job);
        if (step.cancel_requested || job.status === "interrupted" || job.status === "running") this.requiresReconciliation();
      } else if (!WORKFLOW_OPS[step.op].readOnly) this.assertNeverDispatched(row,step);
      else reads.push(this.readProof(row, step));
    }
    return reads;
  }

  private checkPrerequisites(row: WorkflowRow, definition: WorkflowDefinition, step: StepRow): void {
    if (definition.failure_policy === "stop" && this.db.query(
      "SELECT 1 FROM workflow_steps WHERE workflow_id=? AND status IN ('failed','interrupted','unknown') LIMIT 1",
    ).get(row.id)) throw new ToolError("Workflow stopped after another step failed", "failed_dependency");
    const index = new Map(definition.steps.map(item => [item.id,item]));
    for (const id of ancestorsOf(index, step.step_id)) {
      const parent = this.db.query("SELECT * FROM workflow_steps WHERE workflow_id=? AND step_id=?").get(row.id,id) as StepRow | null;
      if (!parent || parent.status !== "succeeded") this.requiresReconciliation();
      this.stepDefinition(definition,parent);
      if (parent.op === "exec") this.assertBinding(row,parent,parent.job_id ? this.jobs.get(parent.job_id) : null);
      // Authorization can yield after resume preflight; don't trust a stale ancestor at dispatch.
      if ((parent.op === "artifact_register" || parent.op === "artifact_verify") &&
          this.db.query("SELECT 1 FROM workflow_events WHERE workflow_id=? AND kind='workflow.resumed' LIMIT 1").get(row.id)) {
        this.assertArtifactReceipt(row, parent);
      }
    }
  }

  private async admitJob(job: Job): Promise<() => number> {
    const row = this.db.query("SELECT * FROM workflows WHERE id=?").get(String(job.meta?.workflow_id)) as WorkflowRow | null;
    if (!row) this.requiresReconciliation();
    const ctx = await this.authorizeBackground(row,"bridge.exec");
    // Invoked synchronously inside the same immediate transaction as queued -> running.
    return () => {
      const current = this.requireRow(ctx,row.id);
      const step = this.db.query("SELECT * FROM workflow_steps WHERE workflow_id=? AND step_id=?")
        .get(row.id,String(job.meta?.step_id)) as StepRow | null;
      const live = this.jobs.get(job.id);
      if (this.closed || this.identity(row) !== this.identity(current) || !step || step.status !== "running" ||
          step.cancel_requested || !["pending","running"].includes(current.status) || current.cancel_requested_at !== null ||
          live?.status !== "queued" || JSON.stringify(live) !== JSON.stringify(job)) this.requiresReconciliation();
      const definition = this.definitionOf(ctx,current);
      this.stepDefinition(definition,step);
      this.checkPrerequisites(current,definition,step);
      this.assertBinding(current,step,live);
      return Math.min(current.deadline_at ?? Infinity, step.deadline_at ?? Infinity) - Date.now();
    };
  }

  private async fault(point: string): Promise<void> {
    if (this.deps.fault) await this.deps.fault(point);
  }

  validate(ctx: ToolContext, raw: unknown) {
    return validateWorkflow(ctx, this.deps.tools, raw);
  }

  /** Revalidates the persisted principal and its current scope without a bearer token. */
  async assertActive(ctx: ToolContext, scope: string): Promise<void> {
    this.requireOwner(ctx);
    if (!ctx.principal.scopes.includes(scope)) throw new ToolError(`Workflow requires ${scope} authorization`, "forbidden");
    if (this.auth && !(await this.auth.isPrincipalActive(ctx.principal, scope))) {
      throw new ToolError("Workflow principal is no longer active", "forbidden");
    }
  }

  private assertWorkspaceBinding(ctx: ToolContext, row: WorkflowRow, strict = true): void {
    this.requireOwner(ctx);
    if(row.access_profile!==ctx.config.accessProfile || !row.workspace_root) throw new ToolError("Workflow access profile or root changed","forbidden");
    let definition: WorkflowDefinition;
    try {
      if (strict) {
        definition = this.definitionOf(ctx, row);
      } else {
        const parsed = parseStrictJson<unknown>(row.definition_json, `definition:${row.id}`);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) stateInvalid(`definition:${row.id}`);
        definition = parsed as WorkflowDefinition;
      }
    } catch (error) {
      if (error instanceof ToolError && error.code === "workflow_state_invalid") {
        throw new ToolError("Workflow workspace authorization changed; access is denied", "forbidden");
      }
      throw error;
    }
    const meta = parseObject(row.meta_json, "workflow meta");
    if(!meta || typeof meta.binding_root !== "string") throw new ToolError("Workflow binding evidence missing","forbidden");
    const norm=(p:string)=>process.platform==="win32"?p.toLowerCase():p;
    const base=row.workspace?ctx.config.workspaces[row.workspace]?.path:definition.cwd&&isAbsolute(definition.cwd)?row.workspace_root:ctx.config.defaultCwd;
    if(!base || norm(realpathSync.native(base))!==norm(meta.binding_root)) throw new ToolError("Workflow workspace authorization changed; access is denied","forbidden");
    const target=resolveToolCwd(ctx,{workspace:row.workspace??undefined,cwd:definition.cwd});
    if(norm(realpathSync.native(target.absolute))!==norm(row.workspace_root)) throw new ToolError("Workflow working directory changed","forbidden");
  }

  /** Re-parses persisted definition state and verifies that its immutable binding still matches the row. */
  private definitionOf(ctx: ToolContext, row: WorkflowRow): WorkflowDefinition {
    let raw: unknown;
    try { raw = JSON.parse(row.definition_json); }
    catch { stateInvalid("workflow definition"); }
    const structuralCtx: ToolContext = {
      ...ctx,
      principal: { ...ctx.principal, scopes: ["bridge.read", "bridge.write", "bridge.exec", "bridge.agent"] },
    };
    const checked = validateWorkflow(structuralCtx, this.deps.tools, raw);
    if (!checked.valid || !checked.value) {
      stateInvalid(checked.errors[0]?.message ?? "workflow definition");
    }
    const value = checked.value;
    const meta = parseObject(row.meta_json, "workflow meta");
    if (!meta || typeof meta.binding_root !== "string") stateInvalid("workflow binding");
    if (value.fingerprint !== row.fingerprint) stateInvalid("workflow fingerprint");
    if (value.workspace_root !== row.workspace_root) stateInvalid("workflow workspace root");
    if (value.binding_root !== meta.binding_root) stateInvalid("workflow binding root");
    return value.definition;
  }

  /** Ensures duplicated step columns cannot diverge from the immutable definition. */
  private stepDefinition(definition: WorkflowDefinition, row: StepRow): WorkflowStep {
    const step = definition.steps.find(item => item.id === row.step_id);
    if (!step) stateInvalid(`step ${row.step_id} is missing from the definition`);
    const same = (value: unknown, encoded: string | null) => encoded !== null && JSON.stringify(value) === encoded;
    if (step.op !== row.op
      || !same(step.args, row.args_json)
      || !same(step.depends_on, row.depends_json)
      || !same(step.verify, row.verify_json)
      || !same(step.retry, row.retry_json)
      || (row.timeout_ms !== null && row.timeout_ms !== step.timeout_ms)) {
      stateInvalid(`step ${row.step_id} columns do not match the definition`);
    }
    return step;
  }

  private requireOwner(ctx: ToolContext): void {
    if (ctx.config.accessProfile !== "owner") throw new ToolError("Workflows are owner-only", "forbidden");
  }

  private event(workflowId: string, kind: string, stepId: string | null, detail?: unknown): void {
    const seq = ((this.db.query("SELECT COALESCE(MAX(seq), 0) + 1 AS seq FROM workflow_events WHERE workflow_id = ?").get(workflowId) as { seq: number }).seq);
    const bounded = boundedJson(detail ?? {}, 4096);
    this.db.run(
      "INSERT INTO workflow_events (workflow_id, seq, kind, step_id, detail_json, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      [workflowId, seq, kind, stepId, bounded.text, Date.now()],
    );
  }

  private requireRow(ctx: ToolContext, id: string): WorkflowRow {
    this.requireOwner(ctx);
    const row = this.db.query("SELECT * FROM workflows WHERE id = ?").get(id) as WorkflowRow | null;
    if (!row) throw new ToolError("Workflow not found", "unknown_workflow");
    if (row.owner_sub !== ctx.principal.sub || row.access_profile !== ctx.config.accessProfile) {
      throw new ToolError("Workflow is not owned by this principal", "forbidden");
    }
    try { this.assertWorkspaceBinding(ctx, row); }
    catch (error) {
      if (error instanceof ToolError) throw error;
      throw new ToolError("Workflow workspace authorization changed; access is denied", "forbidden");
    }
    return row;
  }

  private principal(row: WorkflowRow): Principal {
    const scopes = parseJson<unknown>(row.scopes_json, []);
    if (!Array.isArray(scopes) || scopes.some(scope => typeof scope !== "string")) stateInvalid("workflow scopes");
    return {
      sub: row.owner_sub,
      scopes: scopes as string[],
      kind: row.token_kind === "oauth" ? "oauth" : "bypass",
      tokenId: row.token_id ?? undefined,
      clientId: row.client_id ?? undefined,
      expiresAt: undefined,
    };
  }

  private async authorizeBackground(row: WorkflowRow, scope: string): Promise<ToolContext> {
    if(this.closed || this.config.accessProfile!=="owner" || row.access_profile!==this.config.accessProfile) throw new ToolError("Workflow execution authorization changed","forbidden");
    const principal = this.principal(row);
    if (!principal.scopes.includes(scope)) throw new ToolError(`Workflow no longer has ${scope} authorization`, "forbidden");
    if (this.auth && !(await this.auth.isPrincipalActive(principal, scope))) {
      throw new ToolError("Workflow principal is no longer active", "forbidden");
    }
    const ctx: ToolContext = {
      principal,
      db: this.db,
      config: this.config,
      engine: this.jobs,
      workflows: this,
    } as ToolContext;
    if (row.workspace_root) {
      try { this.assertWorkspaceBinding(ctx, row); }
      catch { throw new ToolError("Workflow workspace authorization changed; access is denied", "forbidden"); }
    }
    return ctx;
  }

  submit(ctx: ToolContext, raw: unknown, idempotencyKey: string): WorkflowView & { deduplicated: boolean } {
    this.requireOwner(ctx);
    const validated = validateDefinitionsOrThrow(this.validate(ctx, raw));
    const idemHash = createHash("sha256").update(`${ctx.principal.sub}\0${idempotencyKey}`).digest("hex");
    const existing = this.db.query("SELECT * FROM workflows WHERE owner_sub = ? AND idem_hash = ?").get(ctx.principal.sub, idemHash) as WorkflowRow | null;
    if (existing) {
      if (existing.fingerprint !== validated.fingerprint) throw new ToolError("Idempotency key was already used with a different workflow definition", "idempotency_conflict");
      return { ...this.view(ctx, existing.id), deduplicated: true };
    }
    const active = (this.db.query("SELECT COUNT(*) AS count FROM workflows WHERE owner_sub = ? AND status IN ('pending','running','cancelling','interrupted')").get(ctx.principal.sub) as { count: number }).count;
    if (active >= MAX_ACTIVE_WORKFLOWS) throw new ToolError(`At most ${MAX_ACTIVE_WORKFLOWS} active workflows are allowed`, "resource_busy");
    const id = "wf_" + randomUUID().replaceAll("-", "");
    const timestamp = Date.now();
    try {
      this.db.transaction(() => {
        this.db.run(
          `INSERT INTO workflows (id, owner_sub, access_profile, scopes_json, token_id, client_id, token_kind, workspace, workspace_root, cwd_input, display_name, fingerprint, definition_json, status, failure_policy, deadline_at, created_at, updated_at, idem_hash, meta_json)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?)`,
          [id, ctx.principal.sub, ctx.config.accessProfile, JSON.stringify(ctx.principal.scopes), ctx.principal.tokenId ?? null,
            ctx.principal.clientId ?? null, ctx.principal.kind, validated.workspace, validated.workspace_root, validated.cwd_input,
            validated.display_name, validated.fingerprint, JSON.stringify(validated.definition), validated.definition.failure_policy,
            timestamp + validated.definition.deadline_ms, timestamp, timestamp, idemHash, JSON.stringify({ remote: ctx.remote ?? null,binding_root:validated.binding_root })],
        );
        for (const step of validated.definition.steps) {
          this.db.run(
            `INSERT INTO workflow_steps (workflow_id, step_id, op, args_json, depends_json, verify_json, retry_json, timeout_ms, status, attempt, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?)`,
            [id, step.id, step.op, JSON.stringify(step.args), JSON.stringify(step.depends_on), JSON.stringify(step.verify), JSON.stringify(step.retry), step.timeout_ms, timestamp],
          );
        }
        this.event(id, "workflow.created", null, { fingerprint: validated.fingerprint, steps: validated.definition.steps.length });
      })();
    } catch (error) {
      const raced = this.db.query("SELECT * FROM workflows WHERE owner_sub = ? AND idem_hash = ?").get(ctx.principal.sub, idemHash) as WorkflowRow | null;
      if (raced) {
        if (raced.fingerprint !== validated.fingerprint) throw new ToolError("Idempotency key was already used with a different workflow definition", "idempotency_conflict");
        return { ...this.view(ctx, raced.id), deduplicated: true };
      }
      throw error;
    }
    void this.pump(ctx, id).catch(error => this.log("workflow.pump.error", error instanceof Error ? error.message : String(error)));
    return { ...this.view(ctx, id), deduplicated: false };
  }

  view(ctx: ToolContext, id: string): WorkflowView {
    const row = this.requireRow(ctx, id);
    const steps = this.db.query("SELECT * FROM workflow_steps WHERE workflow_id = ? ORDER BY rowid").all(id) as StepRow[];
    const events = this.db.query("SELECT seq, kind, step_id, detail_json, created_at FROM workflow_events WHERE workflow_id = ? ORDER BY seq DESC LIMIT 20").all(id) as EventRow[];
    let stateInvalid = false;
    const decode = <T>(value: string | null, label: string, fallback: T): T => {
      if (!value) return fallback;
      try {
        const parsed = JSON.parse(value);
        if (parsed !== null && typeof parsed === "object") return parsed as T;
        stateInvalid = true;
        return { invalid_state: label } as T;
      } catch {
        stateInvalid = true;
        return { invalid_state: label } as T;
      }
    };
    const counts = { total: steps.length, succeeded: 0, running: 0, pending: 0, failed: 0, blocked: 0, interrupted: 0, unknown: 0 };
    for (const step of steps) {
      if (step.status === "succeeded") counts.succeeded++;
      else if (step.status === "running" || step.status === "dispatching") counts.running++;
      else if (step.status === "pending" || step.status === "ready") counts.pending++;
      else if (step.status === "failed") counts.failed++;
      else if (step.status === "blocked") counts.blocked++;
      else if (step.status === "interrupted" || step.status === "cancelled") counts.interrupted++;
      else if (step.status === "unknown") counts.unknown++;
    }
    const recovery: string[] = [];
    if (row.status === "interrupted") recovery.push("workflow_resume");
    if (steps.some(step => step.status === "interrupted" || step.status === "unknown")) recovery.push("inspect_uncertain_steps");
    if (stateInvalid) recovery.push("inspect_invalid_state");
    return {
      id: row.id,
      status: row.status,
      display_name: row.display_name,
      fingerprint: row.fingerprint,
      created_at: nowIso(row.created_at)!,
      updated_at: nowIso(row.updated_at)!,
      deadline_at: nowIso(row.deadline_at),
      steps: counts,
      step_detail: steps.map(step => ({
        id: step.step_id,
        op: step.op,
        status: step.status,
        attempt: step.attempt,
        job_id: step.job_id,
        depends_on: decode<string[]>(step.depends_json, `depends:${step.step_id}`, []),
        error: decode<Record<string, unknown> | null>(step.error_json, `error:${step.step_id}`, null),
        result: decode<Record<string, unknown> | null>(step.result_json, `result:${step.step_id}`, null),
      })),
      events: events.map(event => ({
        seq: event.seq, kind: event.kind, step_id: event.step_id,
        created_at: nowIso(event.created_at)!, detail: decode<Record<string, unknown> | null>(event.detail_json, `event:${event.seq}`, null),
      })),
      recovery,
      ...(stateInvalid ? { state_invalid: true } : {}),
    };
  }

  get(ctx: ToolContext, id: string) { return this.view(ctx, id); }

  list(ctx: ToolContext, opts: { status?: WorkflowStatus; limit: number; offset: number }) {
    this.requireOwner(ctx);
    const rows = this.db.query("SELECT * FROM workflows WHERE owner_sub = ? ORDER BY created_at DESC, id DESC").all(ctx.principal.sub) as WorkflowRow[];
    const visible = rows.filter(row => {
      if (opts.status && row.status !== opts.status) return false;
      try { this.assertWorkspaceBinding(ctx, row, false); return true; } catch { return false; }
    });
    const page = visible.slice(opts.offset, opts.offset + opts.limit);
    return {
      items: page.map(row => ({
        id: row.id, status: row.status, display_name: row.display_name, created_at: nowIso(row.created_at),
        updated_at: nowIso(row.updated_at), deadline_at: nowIso(row.deadline_at),
      })),
      total: visible.length,
      limit: opts.limit,
      offset: opts.offset,
      next_offset: opts.offset + page.length < visible.length ? opts.offset + page.length : null,
    };
  }

  events(ctx: ToolContext, id: string, sinceSeq: number, limit: number) {
    this.requireRow(ctx, id);
    const rows = this.db.query("SELECT seq, kind, step_id, detail_json, created_at FROM workflow_events WHERE workflow_id = ? AND seq > ? ORDER BY seq LIMIT ?").all(id, sinceSeq, Math.min(limit,32)+1) as EventRow[];
    const page=rows.slice(0,Math.min(limit,32));
    return {
      workflow_id: id,
      items: page.map(row => ({ seq: row.seq, kind: row.kind, step_id: row.step_id, created_at: nowIso(row.created_at)!, detail: parseJson(row.detail_json, null) })),
      next_seq: page.length ? page[page.length - 1]!.seq : sinceSeq,
      has_more: rows.length > page.length,
    };
  }

  /** Within the cancellation transaction, close attempts whose completion callbacks died with the old engine. */
  private settleInterruptedCancellation(id: string): void {
    const now = Date.now();
    this.db.run(`UPDATE workflow_steps SET status=CASE
      WHEN op IN ('exec','artifact_register','artifact_verify') AND
        (attempt>0 OR job_id IS NOT NULL OR result_json IS NOT NULL OR EXISTS (
          SELECT 1 FROM workflow_events e WHERE e.workflow_id=workflow_steps.workflow_id AND e.step_id=workflow_steps.step_id
        )) THEN 'unknown'
      ELSE 'cancelled' END, cancel_requested=1, ended_at=COALESCE(ended_at,?), updated_at=?
      WHERE workflow_id=? AND status IN ('pending','ready','dispatching','running','interrupted')`, [now, now, id]);
    this.db.run(`UPDATE workflow_attempts SET status=COALESCE((SELECT s.status FROM workflow_steps s
      WHERE s.workflow_id=workflow_attempts.workflow_id AND s.step_id=workflow_attempts.step_id
        AND s.attempt=workflow_attempts.attempt),'unknown'), ended_at=COALESCE(ended_at,?)
      WHERE workflow_id=? AND status IN ('queued','dispatching','running','interrupted')`, [now, id]);
  }

  async cancel(ctx: ToolContext, id: string): Promise<WorkflowView> {
    const row = this.requireRow(ctx, id);
    if (["succeeded", "failed", "cancelled"].includes(row.status)) return this.view(ctx, id);
    this.db.transaction(() => {
      // Replays may still sweep jobs below, but only the first request owns the transition and event.
      const requested = this.db.run("UPDATE workflows SET status = 'cancelling', cancel_requested_at = ?, updated_at = ? WHERE id = ? AND cancel_requested_at IS NULL AND status IN ('pending','running','interrupted','cancelling')", [Date.now(), Date.now(), id]);
      if (!requested.changes) return;
      if (row.status === "interrupted") this.settleInterruptedCancellation(id);
      this.db.run("UPDATE workflow_steps SET cancel_requested=1,status=CASE WHEN status IN ('pending','ready','dispatching') THEN 'cancelled' ELSE status END,updated_at=?,ended_at=CASE WHEN status IN ('pending','ready','dispatching') THEN ? ELSE ended_at END WHERE workflow_id=? AND status IN ('pending','ready','dispatching','running')",[Date.now(),Date.now(),id]);
      this.db.run("UPDATE workflow_attempts SET status='cancelled',ended_at=? WHERE workflow_id=? AND status='dispatching' AND EXISTS(SELECT 1 FROM workflow_steps s WHERE s.workflow_id=workflow_attempts.workflow_id AND s.step_id=workflow_attempts.step_id AND s.attempt=workflow_attempts.attempt AND s.status='cancelled')",[Date.now(),id]);
      this.event(id, "workflow.cancel_requested", null, {});
    })();
    await this.fault("cancel.after_request");
    for (const job of this.ownedActiveJobs(id)) this.jobs.cancel(job);
    await this.finalize(ctx, id, false);
    return this.view(ctx, id);
  }

  async resume(ctx: ToolContext, id: string): Promise<WorkflowView> {
    if (this.resuming.has(id)) throw new ToolError("Workflow resume is already in progress", "resource_busy");
    this.resuming.add(id);
    try { return await this.resumeUnlocked(ctx, id); }
    finally { this.resuming.delete(id); }
  }

  private async resumeUnlocked(ctx: ToolContext, id: string): Promise<WorkflowView> {
    const row = this.requireRow(ctx, id);
    if (["succeeded", "failed", "cancelled"].includes(row.status)) return this.view(ctx, id);
    if (row.cancel_requested_at) return this.view(ctx, id);
    if (row.status === "running" || row.status === "pending") {
      await this.pump(ctx, id);
      return this.view(ctx, id);
    }
    const initialSteps = this.db.query("SELECT * FROM workflow_steps WHERE workflow_id=?").all(id) as StepRow[];
    const definition = this.definitionOf(ctx, row);
    for (const item of initialSteps) this.stepDefinition(definition, item);
    await this.authorizeForDispatch(row, initialSteps);
    if(row.deadline_at!==null && Date.now()>=row.deadline_at) throw new ToolError("Workflow deadline exceeded","workflow_deadline_exceeded");
    await this.fault("resume.before");
    // Cancellation owns the whole snapshot once requested, even before it finishes its job sweep.
    if (this.closed || !this.db.query("SELECT 1 FROM workflows WHERE id=? AND status='interrupted' AND cancel_requested_at IS NULL").get(id)) {
      return this.view(ctx, id);
    }
    const steps = this.db.query("SELECT * FROM workflow_steps WHERE workflow_id = ? ORDER BY rowid").all(id) as StepRow[];
    const snapshot = this.requireRow(ctx,id);
    if (this.identity(snapshot) !== this.identity(row) || steps.length !== definition.steps.length) this.requiresReconciliation();
    for (const step of steps) this.stepDefinition(definition,step);
    const reads = this.preflightResume(snapshot, steps, definition);
    for (const step of steps) {
      if (["succeeded", "failed", "blocked", "cancelled"].includes(step.status)) continue;
      const job = step.job_id ? this.jobs.get(step.job_id) : null;
      if (job?.status === "succeeded") {
        // A completed job is not a completed step: re-read persisted state after asynchronous verification.
        const verification = await this.verify(ctx, row, step);
        await this.authorizeBackground(row, "bridge.read");
        const afterStep = this.db.query("SELECT status,attempt,deadline_at,cancel_requested FROM workflow_steps WHERE workflow_id=? AND step_id=?").get(id, step.step_id) as Pick<StepRow,"status"|"attempt"|"deadline_at"|"cancel_requested">|null;
        const afterWorkflow = this.db.query("SELECT status,deadline_at,cancel_requested_at FROM workflows WHERE id=?").get(id) as Pick<WorkflowRow,"status"|"deadline_at"|"cancel_requested_at">|null;
        // Do not continue through a stale snapshot or overwrite cancellation's unknown outcomes.
        if (this.closed || !afterWorkflow || afterWorkflow.status !== "interrupted" || afterWorkflow.cancel_requested_at !== null
          || !afterStep || afterStep.cancel_requested || afterStep.attempt !== step.attempt || afterStep.status !== step.status) {
          return this.view(ctx, id);
        }
        const latest = this.requireRow(ctx,id);
        const fresh = this.db.query("SELECT * FROM workflow_steps WHERE workflow_id=? AND step_id=?").get(id,step.step_id) as StepRow;
        const completed = this.jobs.get(job.id);
        if (this.identity(latest) !== this.identity(row) || completed?.status !== "succeeded") this.requiresReconciliation();
        this.stepDefinition(definition,fresh);
        this.assertBinding(latest,fresh,completed);
        if (afterWorkflow.deadline_at !== null && Date.now() >= afterWorkflow.deadline_at) {
          const full = this.db.query("SELECT * FROM workflows WHERE id=?").get(id) as WorkflowRow;
          this.expireWorkflow(full);
          return this.view(ctx, id);
        }
        if (!verification.ok) {
          this.db.transaction(() => {
            const error = JSON.stringify({ code: "verification_failed", message: verification.errors.join("; "), retryable: false, transient: false });
            this.db.run("UPDATE workflow_steps SET status = 'failed', ended_at = ?, updated_at = ?, error_json = ? WHERE workflow_id = ? AND step_id = ?", [Date.now(), Date.now(), error, id, step.step_id]);
            this.db.run("UPDATE workflow_attempts SET status = 'failed', ended_at = ?, error_json = ? WHERE workflow_id = ? AND step_id = ? AND attempt = ?", [Date.now(), error, id, step.step_id, step.attempt]);
            this.event(id, "verification.failed", step.step_id, { errors: verification.errors, adopted: true });
          })();
          continue;
        }
        // No asynchronous gap between the final state check and persistence.
        if (afterStep.deadline_at !== null && Date.now() >= afterStep.deadline_at) {
          const failure=JSON.stringify({code:"step_deadline_exceeded",outcome:"unknown",retryable:false});
          this.db.transaction(()=>{
            this.db.run("UPDATE workflow_steps SET status='unknown',ended_at=?,updated_at=?,error_json=? WHERE workflow_id=? AND step_id=? AND attempt=?",[Date.now(),Date.now(),failure,id,step.step_id,step.attempt]);
            this.db.run("UPDATE workflow_attempts SET status='unknown',ended_at=?,error_json=? WHERE workflow_id=? AND step_id=? AND attempt=?",[Date.now(),failure,id,step.step_id,step.attempt]);
            this.event(id,"step.deadline_exceeded",step.step_id,{adopted:true,outcome:"unknown"});
          })();
          continue;
        }
        const result = boundedJson({ job_id: job.id, status: job.status, exit_code: job.exitCode, adopted_job_id: job.id, verified: true });
        this.db.transaction(() => {
          this.db.run("UPDATE workflow_steps SET status = 'succeeded', ended_at = ?, updated_at = ?, result_json = ?, error_json = NULL WHERE workflow_id = ? AND step_id = ?", [job.endedAt ?? Date.now(), Date.now(), result.text, id, step.step_id]);
          this.db.run("UPDATE workflow_attempts SET status = 'succeeded', ended_at = ? WHERE workflow_id = ? AND step_id = ? AND attempt = ?", [job.endedAt ?? Date.now(), id, step.step_id, step.attempt]);
          this.event(id, "step.adopted", step.step_id, { job_id: job.id, verified: true });
        })();
        continue;
      }
      if (job?.status === "queued") {
        this.db.transaction(() => {
          const fresh = this.db.query("SELECT * FROM workflow_steps WHERE workflow_id=? AND step_id=?").get(id,step.step_id) as StepRow;
          this.assertBinding(row,fresh,this.jobs.get(job.id));
          const adopted = this.db.run(`UPDATE workflow_steps SET status='running',updated_at=? WHERE workflow_id=? AND step_id=?
            AND job_id=? AND attempt=? AND status IN ('interrupted','running') AND cancel_requested=0
            AND EXISTS(SELECT 1 FROM workflows WHERE id=? AND status='interrupted' AND cancel_requested_at IS NULL)`,
            [Date.now(),id,step.step_id,job.id,step.attempt,id]);
          if (adopted.changes !== 1) this.requiresReconciliation();
          this.event(id, "step.adopted", step.step_id, { job_id: job.id, status: job.status });
        }).immediate();
        // Start adopted jobs only after the workflow's resume state is committed.
        continue;
      }
      if (job?.status === "failed" || job?.status === "timed_out") {
        const failure = JSON.stringify(errorPayload(new ToolError(`Job ${job.status}`, job.status === "timed_out" ? "job_timed_out" : "job_failed"), false));
        this.db.transaction(() => {
          this.db.run("UPDATE workflow_steps SET status = 'failed', ended_at = ?, updated_at = ?, error_json = ? WHERE workflow_id = ? AND step_id = ?", [job.endedAt ?? Date.now(), Date.now(), failure, id, step.step_id]);
          this.db.run("UPDATE workflow_attempts SET status = 'failed', ended_at = ?, error_json = ? WHERE workflow_id = ? AND step_id = ? AND attempt = ?", [job.endedAt ?? Date.now(), failure, id, step.step_id, step.attempt]);
          this.event(id, "step.failed", step.step_id, { job_id: job.id, status: job.status });
        })();
        continue;
      }
      if (job?.status === "cancelled") {
        this.db.transaction(() => {
          this.db.run("UPDATE workflow_steps SET status = 'cancelled', ended_at = ?, updated_at = ? WHERE workflow_id = ? AND step_id = ?", [job.endedAt ?? Date.now(), Date.now(), id, step.step_id]);
          this.db.run("UPDATE workflow_attempts SET status = 'cancelled', ended_at = ? WHERE workflow_id = ? AND step_id = ? AND attempt = ?", [job.endedAt ?? Date.now(), id, step.step_id, step.attempt]);
          this.event(id, "step.cancelled", step.step_id, { job_id: job.id, adopted: true });
        })();
        continue;
      }
      const operation = WORKFLOW_OPS[step.op];
      const jobState = job?.status ?? (step.job_id ? "missing" : "not_created");
      if (!step.job_id && jobState === "not_created") {
        const attempted = this.db.query("SELECT 1 AS present FROM workflow_attempts WHERE workflow_id = ? AND step_id = ? AND attempt = ?").get(id, step.step_id, step.attempt);
        const dispatched = step.status === "dispatching" || step.status === "running" || Boolean(attempted);
        if (dispatched && (!operation.readOnly || step.op === "exec")) {
          throw new ToolError(`Step ${step.step_id} has dispatch evidence without a linked job; reconciliation is required`, "recovery_requires_reconciliation");
        }
        this.db.run("UPDATE workflow_steps SET status = 'pending', error_json = NULL, updated_at = ? WHERE workflow_id = ? AND step_id = ?", [Date.now(), id, step.step_id]);
        continue;
      }
      if (!operation.readOnly || step.op === "exec") {
        throw new ToolError(`Step ${step.step_id} has an uncertain mutating outcome (${jobState}); reconciliation is required`, "recovery_requires_reconciliation");
      }
      this.db.run("UPDATE workflow_steps SET status = 'pending', error_json = NULL, updated_at = ? WHERE workflow_id = ? AND step_id = ?", [Date.now(), id, step.step_id]);
    }
    const current = this.db.query("SELECT * FROM workflows WHERE id = ?").get(id) as WorkflowRow | null;
    if (!current || ["succeeded", "failed", "cancelled"].includes(current.status)) return this.view(ctx, id);
    if (current.cancel_requested_at) return this.view(ctx, id);
    if (current.deadline_at !== null && Date.now() >= current.deadline_at) {
      this.expireWorkflow(current);
      return this.view(ctx, id);
    }
    await this.authorizeForDispatch(current, this.db.query("SELECT * FROM workflow_steps WHERE workflow_id=?").all(id) as StepRow[]);
    const admitted = this.db.transaction(() => {
      const now = Date.now();
      const changed = this.db.run(`UPDATE workflows SET status='running',started_at=COALESCE(started_at,?),ended_at=NULL,updated_at=?
        WHERE id=? AND status='interrupted' AND cancel_requested_at IS NULL AND (deadline_at IS NULL OR deadline_at>?)`, [now,now,id,now]);
      if (!changed.changes) return changed;
      for (const { step: prior, state, evidence } of reads) {
        const step = this.db.query("SELECT * FROM workflow_steps WHERE workflow_id=? AND step_id=?")
          .get(id, prior.step_id) as StepRow | null;
        if (!step || step.status !== "pending" || step.op !== prior.op || step.attempt !== prior.attempt ||
            step.error_json !== null) this.requiresReconciliation();
        this.stepDefinition(definition, step);
        const fresh = this.readProof(snapshot, step);
        if (fresh.state !== state || fresh.evidence !== evidence) this.requiresReconciliation();
        if (state !== "open") continue;
        const error = errorPayload(new ToolError("Gateway restarted before the read result was certified", "step_interrupted"), true);
        const settled = this.db.run(`UPDATE workflow_attempts SET status='failed', ended_at=?, error_json=?
          WHERE workflow_id=? AND step_id=? AND attempt=?`, [now, JSON.stringify(error), id, step.step_id, step.attempt]);
        if (settled.changes !== 1) this.requiresReconciliation();
      }
      return changed;
    }).immediate();
    if(!admitted.changes){
      const latest=this.db.query("SELECT * FROM workflows WHERE id=?").get(id) as WorkflowRow|null;
      if(latest&&!latest.cancel_requested_at&&latest.deadline_at!==null&&Date.now()>=latest.deadline_at)this.expireWorkflow(latest);
      return this.view(ctx,id);
    }
    this.event(id, "workflow.resumed", null, {});
    for(const s of this.db.query("SELECT job_id FROM workflow_steps WHERE workflow_id=? AND status='running'").all(id) as Array<{job_id:string|null}>) {
      if (!s.job_id) continue;
      const job = this.jobs.get(s.job_id);
      const fresh = this.db.query("SELECT status,cancel_requested_at FROM workflows WHERE id=?").get(id) as {status: WorkflowStatus; cancel_requested_at:number|null}|null;
      if (!fresh || fresh.cancel_requested_at || !["pending","running"].includes(fresh.status)) break;
      if (job?.status === "queued") this.jobs.start(s.job_id);
    }
    await this.pump(ctx, id);
    return this.view(ctx, id);
  }

  private recover(): void {
    if (this.closed) return;
    const active = this.db.query("SELECT * FROM workflows WHERE status IN ('pending','running','cancelling')").all() as WorkflowRow[];
    for (const row of active) {
      if (row.cancel_requested_at) {
        for (const job of this.ownedActiveJobs(row.id)) this.jobs.cancel(job);
        this.db.transaction(() => {
          this.db.run("UPDATE workflows SET status = 'cancelled', ended_at = COALESCE(ended_at, ?), updated_at = ? WHERE id = ?", [Date.now(), Date.now(), row.id]);
          this.settleInterruptedCancellation(row.id);
          this.event(row.id, "workflow.cancelled", null, { reason: "restart completed cancellation" });
        })();
        continue;
      }
      // Metadata is a hold signal, not permission to manufacture missing links.
      this.db.transaction(() => {
        const interruptedAt = Date.now();
        this.db.run("UPDATE workflows SET status = 'interrupted', updated_at = ? WHERE id = ?", [interruptedAt, row.id]);
        // An artifact write may already have committed. Close only its exact open
        // attempt; a claim alone (or contradictory job evidence) is not a receipt.
        const writes = this.db.query(`SELECT s.step_id, s.attempt FROM workflow_steps s
          JOIN workflow_attempts a ON a.workflow_id=s.workflow_id AND a.step_id=s.step_id AND a.attempt=s.attempt
          WHERE s.workflow_id=? AND s.op IN ('artifact_register','artifact_verify') AND s.attempt=1
            AND s.status IN ('dispatching','running') AND a.status=s.status AND s.cancel_requested=0
            AND s.job_id IS NULL AND a.job_id IS NULL AND s.ended_at IS NULL AND a.ended_at IS NULL
            AND s.result_json IS NULL AND a.result_json IS NULL AND s.error_json IS NULL AND a.error_json IS NULL
            AND s.started_at>=? AND a.started_at>=s.started_at AND a.started_at<=? AND a.started_at<s.deadline_at
            AND s.updated_at<=? AND s.updated_at<s.deadline_at
            AND ((s.status='dispatching' AND s.updated_at=s.started_at) OR (s.status='running' AND s.updated_at>=a.started_at))
            AND NOT EXISTS(SELECT 1 FROM workflow_attempts b WHERE b.workflow_id=s.workflow_id AND b.step_id=s.step_id AND b.attempt<>1)`)
          .all(row.id, row.created_at, interruptedAt, interruptedAt) as Pick<StepRow, "step_id" | "attempt">[];
        const error = JSON.stringify({ code: "recovery_requires_reconciliation", outcome: "unknown",
          message: "Gateway restarted before the artifact operation was certified", retryable: false, transient: false });
        for (const write of writes) {
          if (this.hasDispatchEvidence(row, write, null)) continue;
          const key = [row.id, write.step_id, write.attempt];
          this.db.run(`UPDATE workflow_attempts SET status='unknown', ended_at=?, error_json=COALESCE(error_json,?)
            WHERE workflow_id=? AND step_id=? AND attempt=?`, [interruptedAt, error, ...key]);
          this.db.run(`UPDATE workflow_steps SET status='unknown', ended_at=?, updated_at=?, error_json=COALESCE(error_json,?)
            WHERE workflow_id=? AND step_id=? AND attempt=?`, [interruptedAt, interruptedAt, error, ...key]);
        }
        // The generic interrupted step below erases the distinction between
        // a claim, a dispatch and a running tool. Preserve only an exact open pair.
        const reads = this.db.query(`SELECT s.step_id,s.op,s.attempt,s.status,a.started_at,s.started_at AS step_start,s.deadline_at
          FROM workflow_steps s JOIN workflow_attempts a USING(workflow_id,step_id,attempt)
          WHERE s.workflow_id=? AND s.status IN ('running','dispatching') AND s.status=a.status AND s.attempt>0
            AND s.cancel_requested=0 AND s.job_id IS NULL AND a.job_id IS NULL AND s.ended_at IS NULL AND a.ended_at IS NULL
            AND s.result_json IS NULL AND a.result_json IS NULL AND a.error_json IS NULL
            AND (s.error_json IS NULL OR EXISTS(SELECT 1 FROM workflow_attempts p WHERE p.workflow_id=s.workflow_id
              AND p.step_id=s.step_id AND p.attempt=s.attempt-1 AND p.status='failed' AND p.error_json=s.error_json))
            AND s.started_at>=? AND a.started_at BETWEEN s.started_at AND ? AND a.started_at<s.deadline_at
            AND s.updated_at BETWEEN s.started_at AND ? AND s.updated_at<s.deadline_at
            AND CASE WHEN s.status='running' THEN s.updated_at>=a.started_at ELSE s.updated_at<=a.started_at END`)
          .all(row.id, row.created_at, interruptedAt, interruptedAt) as Array<
            Pick<StepRow,"step_id"|"op"|"attempt"|"status"|"started_at"|"deadline_at"> & {step_start:number}>;
        for (const {step_id, ...detail} of reads) {
          if (WORKFLOW_OPS[detail.op]?.readOnly && !this.hasDispatchEvidence(row, {step_id}, null))
            this.event(row.id, "step.interrupted", step_id, { ...detail, interrupted_at: interruptedAt });
        }
        this.db.run(`UPDATE workflow_steps SET status=CASE
          WHEN status IN ('dispatching','running') AND job_id IS NULL AND op IN ('exec','artifact_register','artifact_verify')
          THEN 'unknown' ELSE 'interrupted' END, updated_at=?
          WHERE workflow_id=? AND status IN ('pending','ready','dispatching','running')`, [interruptedAt,row.id]);
        this.event(row.id, "workflow.interrupted", null, { reason: "gateway restart" });
      })();
    }
    if (active.length) this.log("workflow.recovered", String(active.length));
  }

  private async authorizeForDispatch(row: WorkflowRow, steps: StepRow[]): Promise<ToolContext> {
    const required = new Set<string>();
    for (const step of steps) required.add(WORKFLOW_OPS[step.op].scope === "exec" ? "bridge.exec" : WORKFLOW_OPS[step.op].scope === "write" ? "bridge.write" : "bridge.read");
    const ctx = await this.authorizeBackground(row, "bridge.read");
    for(const scope of required) {
      if(!ctx.principal.scopes.includes(scope) || (this.auth && !(await this.auth.isPrincipalActive(ctx.principal,scope)))) throw new ToolError("Workflow operation authorization lost","forbidden");
    }
    return ctx;
  }

  private async onJobComplete(job: Job): Promise<void> {
    const meta = job.meta as Record<string, unknown> | null;
    const workflowId = typeof meta?.workflow_id === "string" ? meta.workflow_id : null;
    if (!workflowId) return;
    const row = this.db.query("SELECT * FROM workflows WHERE id = ?").get(workflowId) as WorkflowRow | null;
    if (!row || ["succeeded", "failed", "cancelled"].includes(row.status)) return;
    const stepId = typeof meta?.step_id === "string" ? meta.step_id : null;
    if (!stepId) return;
    let ctx:ToolContext;
    try{ctx=await this.authorizeBackground(row,"bridge.read");}catch(error){if(!this.closed)this.failClosed(workflowId,error);return;}
    if(this.closed)return;
    const step = this.db.query("SELECT * FROM workflow_steps WHERE workflow_id = ? AND step_id = ?").get(workflowId, stepId) as StepRow | null;
    if (!step || step.job_id !== job.id) return;
    await this.fault("complete.before_result");
    if (this.closed) return;
    this.assertBinding(row,step,job);
    await this.completeStep(ctx, row, step, job);
  }

  private async completeStep(ctx: ToolContext, row: WorkflowRow, step: StepRow, job: Job | null, result?: ToolResult, error?: unknown): Promise<void> {
    if(this.closed)return;
    const current = this.db.query("SELECT status,attempt FROM workflow_steps WHERE workflow_id = ? AND step_id = ?").get(row.id, step.step_id) as { status: StepStatus;attempt:number } | null;
    if (!current || current.attempt!==step.attempt || !["running", "dispatching"].includes(current.status)) return;
    const live = this.db.query("SELECT * FROM workflows WHERE id=?").get(row.id) as WorkflowRow|null;
    if (!live || ["succeeded","failed","cancelled","interrupted"].includes(live.status)) return;
    // Record a known non-dispatch first. Ordinary expiry must remain conservative
    // for all other running mutations whose effects cannot be ruled out.
    const unstarted = error instanceof UndispatchedDeadline;
    if (!unstarted && !live.cancel_requested_at && live.deadline_at !== null && Date.now() >= live.deadline_at) {
      this.expireWorkflow(live);
      return;
    }
    if (job?.status === "interrupted" || job?.status === "cancelled") {
      const attemptStatus = job.status === "cancelled" ? "cancelled" : "failed";
      this.db.transaction(() => {
        this.db.run("UPDATE workflow_steps SET status = 'interrupted', ended_at = ?, updated_at = ?, error_json = ? WHERE workflow_id = ? AND step_id = ?", [Date.now(), Date.now(), JSON.stringify(errorPayload(new ToolError(`Job ${job.status}`, `job_${job.status}`), false)), row.id, step.step_id]);
        this.db.run("UPDATE workflow_attempts SET status = ?, ended_at = ?, error_json = ? WHERE workflow_id = ? AND step_id = ? AND attempt = ?", [attemptStatus, Date.now(), JSON.stringify(errorPayload(new ToolError(`Job ${job.status}`, `job_${job.status}`), false)), row.id, step.step_id, step.attempt]);
        this.event(row.id, "step.interrupted", step.step_id, { job_id: job.id, status: job.status });
      })();
      await this.finalize(ctx, row.id);
      return;
    }
    if (job && job.status !== "succeeded") {
      const failure = job.status === "timed_out" ? "job_timed_out" : "job_failed";
      this.db.transaction(() => {
        this.db.run("UPDATE workflow_steps SET status = 'failed', ended_at = ?, updated_at = ?, error_json = ? WHERE workflow_id = ? AND step_id = ?", [Date.now(), Date.now(), JSON.stringify(errorPayload(new ToolError(`Job ${job.status}`, failure), false)), row.id, step.step_id]);
        this.db.run("UPDATE workflow_attempts SET status = 'failed', ended_at = ?, error_json = ? WHERE workflow_id = ? AND step_id = ? AND attempt = ?", [Date.now(), JSON.stringify(errorPayload(new ToolError(`Job ${job.status}`, failure), false)), row.id, step.step_id, step.attempt]);
        this.event(row.id, job.status === "timed_out" ? "step.deadline_exceeded" : "step.failed", step.step_id, { job_id: job.id, status: job.status });
      })();
      await this.finalize(ctx, row.id);
      return;
    }
    if (error) {
      const operation = WORKFLOW_OPS[step.op];
      const timeoutUncertain = error instanceof ToolError && error.code === "step_dispatch_timeout" && !operation.readOnly;
      // A post-write verification error (including revocation) cannot prove the effect was absent.
      // Preserve the denial code, never the unverified result. Pre-admission failures have no result.
      const unverifiedWrite = operation.scope === "write" && current.status === "running"
        && live.cancel_requested_at !== null && result !== undefined && !result.isError;
      if (timeoutUncertain || unverifiedWrite) {
        const code = error instanceof ToolError ? error.code : "step_completion_failed";
        const message = timeoutUncertain ? "The operation may have completed after the step deadline"
          : "The cancelled operation reported success but its outcome could not be verified";
        const failure = JSON.stringify({ code, message, retryable: false, transient: false, outcome: "unknown" });
        this.db.transaction(() => {
          this.db.run("UPDATE workflow_steps SET status = 'unknown', ended_at = ?, updated_at = ?, error_json = ? WHERE workflow_id = ? AND step_id = ?", [Date.now(), Date.now(), failure, row.id, step.step_id]);
          this.db.run("UPDATE workflow_attempts SET status = 'unknown', ended_at = ?, error_json = ? WHERE workflow_id = ? AND step_id = ? AND attempt = ?", [Date.now(), failure, row.id, step.step_id, step.attempt]);
          this.event(row.id, "step.unknown", step.step_id, { code });
        })();
        await this.finalize(ctx, row.id);
        return;
      }
      const retry = parseStrictJson<{ max_attempts: number }>(step.retry_json, `retry:${step.step_id}`);
      // A cancelled read can still fail. Keep its error, but never enqueue another attempt.
      const cancelled = operation.readOnly && live.cancel_requested_at !== null;
      if (!unstarted && !cancelled && operation.readOnly && step.op !== "exec" && step.attempt < retry.max_attempts) {
        this.db.run("UPDATE workflow_attempts SET status = 'failed', ended_at = ?, error_json = ? WHERE workflow_id = ? AND step_id = ? AND attempt = ?", [Date.now(), JSON.stringify(errorPayload(error, true)), row.id, step.step_id, step.attempt]);
        this.db.run("UPDATE workflow_steps SET status = 'pending', error_json = ?, updated_at = ? WHERE workflow_id = ? AND step_id = ?", [JSON.stringify(errorPayload(error, true)), Date.now(), row.id, step.step_id]);
        this.event(row.id, "step.retry", step.step_id, { attempt: step.attempt });
        await this.finalize(ctx, row.id);
        return;
      }
      this.db.transaction(() => {
        const state = cancelled ? "cancelled" : "failed";
        const detail = errorPayload(error, operation.readOnly);
        const evidence = JSON.stringify(unstarted ? { ...detail, retryable: false, dispatched: false }
          : cancelled ? { ...detail, retryable: false } : detail);
        this.db.run("UPDATE workflow_steps SET status = ?, ended_at = ?, updated_at = ?, error_json = ? WHERE workflow_id = ? AND step_id = ?", [state, Date.now(), Date.now(), evidence, row.id, step.step_id]);
        this.db.run("UPDATE workflow_attempts SET status = ?, ended_at = ?, error_json = ? WHERE workflow_id = ? AND step_id = ? AND attempt = ?", [state, Date.now(), evidence, row.id, step.step_id, step.attempt]);
        this.event(row.id, `step.${state}`, step.step_id, { code: (error as any)?.code ?? "step_failed" });
      })();
      await this.finalize(ctx, row.id);
      return;
    }
    const structured = result?.structured ?? (job
      ? { job_id: job.id, status: job.status, exit_code: job.exitCode }
      : { text: result?.text ?? "" });
    const bounded = boundedJson(structured);
    const verification = await this.verify(ctx, row, step);
    const after=this.db.query("SELECT status,attempt,deadline_at,cancel_requested FROM workflow_steps WHERE workflow_id=? AND step_id=?").get(row.id,step.step_id) as Pick<StepRow,"status"|"attempt"|"deadline_at"|"cancel_requested">|null;
    const wf=this.db.query("SELECT status,deadline_at,cancel_requested_at FROM workflows WHERE id=?").get(row.id) as Pick<WorkflowRow,"status"|"deadline_at"|"cancel_requested_at">|null;
    if(this.closed||!after||!wf||after.attempt!==step.attempt||!["running","dispatching"].includes(after.status)||["succeeded","failed","cancelled","interrupted"].includes(wf.status))return;
    if (job) {
      const fresh = this.db.query("SELECT * FROM workflow_steps WHERE workflow_id=? AND step_id=?").get(row.id,step.step_id) as StepRow;
      const receipt = this.jobs.get(job.id);
      if (receipt?.status !== "succeeded") this.requiresReconciliation();
      this.assertBinding(this.requireRow(ctx,row.id),fresh,receipt);
    }
    if (!wf.cancel_requested_at && wf.deadline_at !== null && Date.now() >= wf.deadline_at) {
      const full = this.db.query("SELECT * FROM workflows WHERE id=?").get(row.id) as WorkflowRow;
      this.expireWorkflow(full);
      return;
    }
    const expired=(after.deadline_at??Infinity)<=Date.now();
    if(expired||after.cancel_requested||wf.cancel_requested_at) {
      const reason=expired?"workflow_deadline_exceeded":"cancel_requested";
      const state=WORKFLOW_OPS[step.op].readOnly?(expired?"failed":"cancelled"):"unknown";
      this.db.transaction(()=>{
        this.db.run("UPDATE workflow_steps SET status=?,ended_at=?,updated_at=?,result_json=?,error_json=? WHERE workflow_id=? AND step_id=?",[state,Date.now(),Date.now(),bounded.text,JSON.stringify({code:reason,outcome_unknown:state==="unknown"}),row.id,step.step_id]);
        this.db.run("UPDATE workflow_attempts SET status=?,ended_at=? WHERE workflow_id=? AND step_id=? AND attempt=?",[state,Date.now(),row.id,step.step_id,step.attempt]);
        this.event(row.id,expired?"step.deadline_exceeded":"step.cancelled",step.step_id,{outcome_unknown:state==="unknown"});
      })();
      await this.finalize(ctx,row.id);return;
    }
    if (!verification.ok) {
      this.db.transaction(() => {
        this.db.run("UPDATE workflow_steps SET status = 'failed', ended_at = ?, updated_at = ?, result_json = ?, error_json = ? WHERE workflow_id = ? AND step_id = ?", [Date.now(), Date.now(), bounded.text, JSON.stringify({ code: "verification_failed", message: verification.errors.join("; "), retryable: false, transient: false }), row.id, step.step_id]);
        this.db.run("UPDATE workflow_attempts SET status = 'failed', ended_at = ?, error_json = ? WHERE workflow_id = ? AND step_id = ? AND attempt = ?", [Date.now(), JSON.stringify({ code: "verification_failed", message: verification.errors.join("; "), retryable: false, transient: false }), row.id, step.step_id, step.attempt]);
        this.event(row.id, "verification.failed", step.step_id, { errors: verification.errors });
      })();
      await this.finalize(ctx, row.id);
      return;
    }
    this.db.transaction(() => {
      this.db.run("UPDATE workflow_steps SET status = 'succeeded', ended_at = ?, updated_at = ?, result_json = ?, error_json = NULL WHERE workflow_id = ? AND step_id = ?", [Date.now(), Date.now(), bounded.text, row.id, step.step_id]);
      this.db.run("UPDATE workflow_attempts SET status = 'succeeded', ended_at = ? WHERE workflow_id = ? AND step_id = ? AND attempt = ?", [Date.now(), row.id, step.step_id, step.attempt]);
      this.event(row.id, "step.succeeded", step.step_id, { job_id: job?.id ?? null, verification: verification.ok });
    })();
    await this.finalize(ctx, row.id);
  }

  private referenceValue(ctx: ToolContext, row: WorkflowRow, definition: WorkflowDefinition, ref: StepReference): unknown {
    const unavailable = () => new ToolError(
      "Workflow reference " + ref.step + "." + ref.field + " is unavailable", "workflow_reference_unresolved",
    );
    const source = this.db.query(
      "SELECT op, status, result_json FROM workflow_steps WHERE workflow_id = ? AND step_id = ?",
    ).get(row.id, ref.step) as Pick<StepRow, "op" | "status" | "result_json"> | null;
    const op = definition.steps.find(step => step.id === ref.step)?.op;
    if (!op || source?.op !== op || source.status !== "succeeded" || !allowsReference(op, ref.field)) throw unavailable();
    const result = parseObject(source.result_json, "result for " + ref.step);
    if (!result) throw unavailable();

    // Manifest tools wrap their typed fields under "artifact". Keep the persisted
    // envelope intact and never interpret arbitrary nested paths on that envelope.
    if (op === "artifact_register" || op === "artifact_verify" || op === "artifact_get") {
      const artifact = result.artifact as Record<string, unknown> | undefined;
      if (typeof artifact?.artifact_id !== "string" || typeof artifact.source_path !== "string") throw unavailable();
      assertArtifactReference(ctx, artifact.artifact_id, artifact.source_path);
      const value = artifact[ref.field];
      if (typeof value !== "string") throw unavailable();
      return value;
    }
    const value = op === "artifact_inspect" ? resolveReference(result, ref.field) : result[ref.field];
    if (value === undefined) throw unavailable();
    return value;
  }

  private async verify(ctx: ToolContext, row: WorkflowRow, step: StepRow): Promise<{ ok: boolean; errors: string[] }> {
    const authCtx = await this.authorizeBackground(row, "bridge.read");
    const definition = this.definitionOf(authCtx, row);
    const stepDef = this.stepDefinition(definition, step);
    if (!stepDef.verify.length) return { ok: true, errors: [] };
    await this.fault("verify.before");
    const errors: string[] = [];
    for (const verification of stepDef.verify as StepVerification[]) {
      try {
        const ctx = await this.authorizeBackground(row, "bridge.read");
        const lookup = (ref: StepReference) => this.referenceValue(ctx, row, definition, ref);
        if (verification.type === "file_exists") {
          const path = typeof verification.path === "string" ? verification.path : String(lookup(verification.path));
          const response = await this.deps.dispatch("fs_stat", { workspace: row.workspace ?? undefined, cwd: row.workspace_root ?? undefined, path }, ctx);
          if (response.isError) errors.push(`file_exists failed for ${path}`);
        } else if (verification.type === "file_sha256") {
          const path = typeof verification.path === "string" ? verification.path : String(lookup(verification.path));
          const expected = typeof verification.sha256 === "string" ? verification.sha256 : String(lookup(verification.sha256));
          const response = await this.deps.dispatch("artifact_inspect", { cwd: row.workspace_root ?? undefined, items: [{ path }], compute_sha256: true, timeout_ms: 30000 }, ctx);
          const structured = response.structured as any;
          if (response.isError || structured?.items?.[0]?.inspection?.verification?.sha256 !== expected.toLowerCase()) errors.push(`file_sha256 failed for ${path}`);
        } else if (verification.type === "artifact_verified") {
          const artifactId = typeof verification.artifact_id === "string" ? verification.artifact_id : String(lookup(verification.artifact_id));
          const response = await this.deps.dispatch("artifact_get", { artifact_id: artifactId, include_state: true }, ctx);
          const artifact = (response.structured as any)?.artifact;
          if (response.isError || artifact?.verification_status !== "verified" || !["verified","current"].includes(artifact?.state)) errors.push(`artifact_verified failed for ${artifactId}`);
        }
      } catch (error) {
        errors.push(error instanceof Error ? error.message : String(error));
      }
    }
    return { ok: errors.length === 0, errors };
  }

  private async finalize(ctx: ToolContext, id: string, repump = true): Promise<void> {
    const row = this.db.query("SELECT * FROM workflows WHERE id = ?").get(id) as WorkflowRow | null;
    if (this.closed || !row || ["succeeded","failed","cancelled","interrupted"].includes(row.status)) return;
    // Process completion may beat the scheduler timer. Enforce the absolute deadline
    // before deriving a terminal status, so the deadline receipt cannot be lost.
    if (!row.cancel_requested_at && row.deadline_at !== null && Date.now() >= row.deadline_at) {
      this.expireWorkflow(row);
      return;
    }
    const steps = this.db.query("SELECT * FROM workflow_steps WHERE workflow_id = ? ORDER BY rowid").all(id) as StepRow[];
    const active = steps.some(step => ["running", "dispatching", "ready"].includes(step.status));
    const pending = steps.some(step => step.status === "pending");
    const failed = steps.some(step => ["failed", "blocked", "interrupted", "unknown"].includes(step.status));
    let status: WorkflowStatus = row.status;
    if (row.cancel_requested_at) {
      status = active ? "cancelling" : "cancelled";
    } else if (active) status = "running";
    else if (pending) status = "pending";
    else if (steps.every(step => step.status === "succeeded")) status = "succeeded";
    else if (failed) status = "failed";
    else if (steps.every(step => step.status === "cancelled")) status = "cancelled";
    if (status !== row.status || (status === "succeeded" && !row.ended_at)) {
      this.db.run("UPDATE workflows SET status = ?, updated_at = ?, ended_at = ? WHERE id = ?", [status, Date.now(), ["succeeded", "failed", "cancelled"].includes(status) ? Date.now() : row.ended_at, id]);
      if (["succeeded", "failed", "cancelled"].includes(status) && status !== row.status) this.event(id, `workflow.${status}`, null, { steps: steps.length });
    }
    if (status === "succeeded" || status === "failed" || status === "cancelled") return;
    if (repump) await this.pump(ctx, id);
  }

  private expireWorkflow(row: WorkflowRow): void {
    const id = row.id;
    const now = Date.now();
    const changed = this.db.transaction(() => {
      const claimed = this.db.run("UPDATE workflows SET status='failed',ended_at=?,updated_at=? WHERE id=? AND status IN ('pending','running','interrupted') AND cancel_requested_at IS NULL", [now,now,id]);
      if (!claimed.changes) return false;
      this.db.run("UPDATE workflow_steps SET status=CASE WHEN status IN ('running','dispatching','interrupted') AND op IN ('exec','artifact_register','artifact_verify') THEN 'unknown' ELSE 'cancelled' END,ended_at=?,updated_at=?,error_json=COALESCE(error_json,?) WHERE workflow_id=? AND status IN ('pending','ready','dispatching','running','interrupted')",[now,now,JSON.stringify({code:"workflow_deadline_exceeded"}),id]);
      this.db.run("UPDATE workflow_attempts SET status=COALESCE((SELECT s.status FROM workflow_steps s WHERE s.workflow_id=workflow_attempts.workflow_id AND s.step_id=workflow_attempts.step_id),'unknown'),ended_at=? WHERE workflow_id=? AND status IN ('running','dispatching')",[now,id]);
      this.event(id,"workflow.deadline_exceeded",null,{});
      return true;
    })();
    if (!changed) return;
    // Close admission durably before cancelling both linked and unlinked jobs.
    for (const job of this.ownedActiveJobs(id)) this.jobs.cancel(job);
  }

  private async pump(ctx: ToolContext, id: string): Promise<void> {
    if (this.closed) return;
    if (this.pumping.has(id)) {
      this.pumpRequested.add(id);
      return;
    }
    this.pumping.add(id);
    try {
      const row = this.db.query("SELECT * FROM workflows WHERE id = ?").get(id) as WorkflowRow | null;
      if (!row || ["succeeded", "failed", "cancelled","interrupted"].includes(row.status)) return;
      if (row.cancel_requested_at) {
        await this.finalize(ctx, id, false);
        return;
      }
      if (row.deadline_at !== null && Date.now() >= row.deadline_at) {
        this.expireWorkflow(row);
        return;
      }
      const steps = this.db.query("SELECT * FROM workflow_steps WHERE workflow_id = ? ORDER BY rowid").all(id) as StepRow[];
      const definition = this.definitionOf(ctx, row);
      const definitionSteps = new Map(definition.steps.map(step => [step.id, step]));
      for (const item of steps) this.stepDefinition(definition, item);
      const byId = new Map(steps.map(step => [step.step_id, step]));
      // Propagate terminal dependency failure to a fixed point, independent of declaration order.
      for(let changed=true;changed;){
        changed=false;
        for(const step of steps){
          if(!["pending","ready"].includes(step.status))continue;
          const deps=definitionSteps.get(step.step_id)!.depends_on;
          if(deps.some(dep=>["failed","blocked","cancelled","interrupted","unknown"].includes(byId.get(dep)?.status??""))){
            step.status="blocked";changed=true;
            this.db.run("UPDATE workflow_steps SET status='blocked',updated_at=?,ended_at=? WHERE workflow_id=? AND step_id=?",[Date.now(),Date.now(),id,step.step_id]);
            this.event(id,"step.blocked",step.step_id,{dependencies:deps});
          }
        }
      }
      let blockedCount = 0;
      const dispatchable: StepRow[] = [];
      const stopFailure = definition.failure_policy === "stop" && steps.some(step => ["failed", "interrupted", "unknown"].includes(step.status));
      for (const step of steps) {
        if (step.status === "pending" || step.status === "ready") {
          const deps = definitionSteps.get(step.step_id)!.depends_on;
          const depStates = deps.map(dep => byId.get(dep)?.status);
          if (depStates.some(state => state === "failed" || state === "blocked" || state === "cancelled" || state === "interrupted" || state === "unknown")) {
            this.db.run("UPDATE workflow_steps SET status = 'blocked', updated_at = ? WHERE workflow_id = ? AND step_id = ?", [Date.now(), id, step.step_id]);
            this.event(id, "step.blocked", step.step_id, { dependencies: deps });
            blockedCount++;
          } else if (stopFailure) {
            this.db.run("UPDATE workflow_steps SET status = 'blocked', updated_at = ? WHERE workflow_id = ? AND step_id = ?", [Date.now(), id, step.step_id]);
            this.event(id, "step.blocked", step.step_id, { reason: "failure_policy_stop" });
            blockedCount++;
          } else if (depStates.every(state => state === "succeeded")) {
            if (step.status !== "ready") this.db.run("UPDATE workflow_steps SET status = 'ready', updated_at = ? WHERE workflow_id = ? AND step_id = ?", [Date.now(), id, step.step_id]);
            dispatchable.push({ ...step, status: "ready" });
          }
        }
      }
      if (blockedCount > 0 && stopFailure) {
        this.event(id, "workflow.failure_policy", null, { policy: definition.failure_policy, blocked: blockedCount });
      }
      const activeSteps = (this.db.query("SELECT COUNT(*) AS count FROM workflow_steps WHERE workflow_id = ? AND status IN ('running','dispatching')").get(id) as { count: number }).count;
      const allowed = Math.max(0, MAX_ACTIVE_STEPS - activeSteps);
      for (const step of dispatchable.slice(0, allowed)) {
        const fresh=this.db.query("SELECT * FROM workflows WHERE id=?").get(id) as WorkflowRow|null;
        if(!fresh||fresh.cancel_requested_at||!["pending","running"].includes(fresh.status))break;
        if(fresh.deadline_at!==null&&Date.now()>=fresh.deadline_at){this.pumpRequested.add(id);break;}
        if(definition.failure_policy==="stop"&&this.db.query("SELECT 1 FROM workflow_steps WHERE workflow_id=? AND status IN ('failed','interrupted','unknown') LIMIT 1").get(id)){this.pumpRequested.add(id);break;}
        const dispatchCtx=await this.authorizeForDispatch(fresh,[step]);
        await this.dispatchStep(dispatchCtx,fresh,step);
      }
      await this.finalize(ctx, id, false);
    } catch (error) {
      if (!this.closed) {
        try { this.failClosed(id, error); }
        catch (failure) { this.log("workflow.pump.error", failure instanceof Error ? failure.message : String(failure)); }
      }
    } finally {
      this.pumping.delete(id);
      if (this.closed) return;
      if (this.pumpRequested.delete(id)) {
        queueMicrotask(() => { if (!this.closed) void this.pump(ctx, id); });
        return;
      }
      const row = this.db.query("SELECT * FROM workflows WHERE id = ?").get(id) as WorkflowRow | null;
      if (row && !["succeeded", "failed", "cancelled"].includes(row.status)) {
        const active = (this.db.query("SELECT COUNT(*) AS count FROM workflow_steps WHERE workflow_id = ? AND status IN ('running','dispatching')").get(id) as { count: number }).count;
        if (active > 0) {
          // Completion is event-driven; this timer is only a slow safety net.
          const timer = setTimeout(() => {
            this.timers.delete(timer);
            if (!this.closed) void this.pump(ctx, id);
          }, 1000);
          timer.unref?.();
          this.timers.add(timer);
        }
      }
    }
  }

  private failClosed(id: string, error: unknown, preserveAttemptsFor: string | null = null): void {
    if (error instanceof ArtifactReceiptConflict) preserveAttemptsFor = error.stepId;
    const row = this.db.query("SELECT * FROM workflows WHERE id = ?").get(id) as WorkflowRow | null;
    if (!row || ["succeeded", "failed", "cancelled"].includes(row.status)) return;
    const code = error instanceof ToolError ? error.code : "workflow_internal_error";
    const failure = JSON.stringify(errorPayload(error, false));
    const jobs = this.ownedActiveJobs(id);
    this.db.transaction(() => {
      this.db.run("UPDATE workflows SET status = 'failed', ended_at = ?, updated_at = ? WHERE id = ?", [Date.now(), Date.now(), id]);
      this.db.run("UPDATE workflow_steps SET status=CASE WHEN (status IN ('running','interrupted') OR step_id=?) AND op IN ('exec','artifact_register','artifact_verify') THEN 'unknown' ELSE 'failed' END,ended_at=COALESCE(ended_at,?),updated_at=?,error_json=COALESCE(error_json,?) WHERE workflow_id=? AND status NOT IN ('succeeded','failed','blocked','cancelled','unknown')",[preserveAttemptsFor,Date.now(),Date.now(),failure,id]);
      this.db.run("UPDATE workflow_attempts SET status=COALESCE((SELECT CASE WHEN s.status='unknown' THEN 'unknown' ELSE 'failed' END FROM workflow_steps s WHERE s.workflow_id=workflow_attempts.workflow_id AND s.step_id=workflow_attempts.step_id),'unknown'),ended_at=COALESCE(ended_at,?),error_json=COALESCE(error_json,?) WHERE workflow_id=? AND step_id IS NOT ? AND status NOT IN ('succeeded','failed','cancelled','unknown')",[Date.now(),failure,id,preserveAttemptsFor]);
      this.event(id, code === "forbidden" ? "workflow.authorization_lost" : "workflow.failed", null, { code, cancelled_jobs: jobs.length });
    })();
    for (const job of jobs) this.jobs.cancel(job);
  }

  private async dispatchExec(row: WorkflowRow, prior: StepRow): Promise<void> {
    await this.fault("dispatch.before_binding");
    const ctx = await this.authorizeBackground(row,"bridge.exec");
    const job = this.db.transaction(() => {
      const current = this.requireRow(ctx,row.id);
      const step = this.db.query("SELECT * FROM workflow_steps WHERE workflow_id=? AND step_id=?")
        .get(row.id,prior.step_id) as StepRow | null;
      if (this.closed || current.cancel_requested_at !== null || !["pending","running"].includes(current.status) ||
          !step || step.status !== "ready" || step.cancel_requested) return null;
      if (this.identity(row) !== this.identity(current) || prior.attempt !== step.attempt) this.requiresReconciliation();
      const dag = this.definitionOf(ctx,current);
      const definition = this.stepDefinition(dag,step);
      this.checkPrerequisites(current,dag,step);
      if (definition.op !== "exec") this.requiresReconciliation();
      this.assertNeverDispatched(current,step);
      const target = resolveToolCwd(ctx, { workspace: current.workspace ?? undefined, cwd: current.workspace_root ?? undefined });
      assertExecAllowed(ctx,target);
      const now = Date.now();
      const deadline = Math.min(current.deadline_at ?? Infinity,now + (step.timeout_ms ?? 300000));
      if (deadline <= now) return null;
      const attempt = step.attempt + 1;
      const label = "workflow:" + row.id + ":" + step.step_id;
      const args = definition.args as { command: string; timeout_ms?: number };
      const created = this.jobs.insertWorkflowJob(this.db, {
        workspace: target.label, command: args.command, cwd: target.absolute, ownerAccess: target.ownerAccess,
        timeoutMs: Math.min(args.timeout_ms ?? Infinity, deadline - now), kind: "exec", label,
        idemKey: label + ":" + attempt, meta: { workflow_id: row.id, step_id: step.step_id, attempt, workflow_binding: 1 },
      });
      const ref = this.db.run("INSERT INTO workflow_job_refs (job_id,workflow_id,step_id,attempt,created_at) VALUES (?,?,?,?,?)",
        [created.id,row.id,step.step_id,attempt,now]);
      const bound = this.db.run(`UPDATE workflow_steps SET status='running',job_id=?,attempt=?,started_at=?,deadline_at=?,updated_at=?
        WHERE workflow_id=? AND step_id=? AND attempt=? AND status='ready' AND job_id IS NULL AND cancel_requested=0`,
        [created.id,attempt,now,deadline,now,row.id,step.step_id,step.attempt]);
      const recorded = this.db.run(`INSERT INTO workflow_attempts (workflow_id,step_id,attempt,job_id,status,started_at)
        VALUES (?,?,?,?,'running',?)`,[row.id,step.step_id,attempt,created.id,now]);
      if (ref.changes !== 1 || bound.changes !== 1 || recorded.changes !== 1) this.requiresReconciliation();
      const linked: StepRow = { ...step, status:"running", attempt, job_id:created.id, started_at:now, deadline_at:deadline };
      this.event(row.id,"step.dispatched",step.step_id,{ op:"exec", attempt, job_id:created.id, binding_v1:workflowBindingReceipt(this.db,created.id) });
      this.assertBinding(current,linked,created);
      if (Date.now() >= deadline) throw new ToolError("Step deadline exceeded", "step_deadline_exceeded");
      return created;
    }).immediate();
    if (!job) return;
    // The claim, job and links are one commit. No asynchronous gap inside it.
    await this.fault("dispatch.after_link");
    if (this.closed) return;
    this.jobs.start(job.id);
    await this.fault("dispatch.after_start");
  }

  private async dispatchStep(ctx: ToolContext, row: WorkflowRow, step: StepRow): Promise<void> {
    if (step.op === "exec") return this.dispatchExec(row,step);
    if (!WORKFLOW_OPS[step.op].readOnly) this.assertNeverDispatched(row,step);
    const attempt = step.attempt + 1;
    const now=Date.now();
    const deadline=Math.min(row.deadline_at??Infinity,now+(step.timeout_ms??300000));
    if(deadline<=now){this.pumpRequested.add(row.id);return;}
    const claimed = this.db.run(
      "UPDATE workflow_steps SET status = 'dispatching', attempt = ?, started_at = COALESCE(started_at, ?), deadline_at=?, updated_at = ? WHERE workflow_id = ? AND step_id = ? AND status IN ('pending','ready')",
      [attempt, now,deadline,now, row.id, step.step_id],
    );
    if (claimed.changes === 0) return;
    await this.fault("dispatch.after_claim");
    const currentRow = this.db.query("SELECT status, cancel_requested_at FROM workflows WHERE id = ?").get(row.id) as { status: string; cancel_requested_at: number | null } | null;
    const currentStep = this.db.query("SELECT status FROM workflow_steps WHERE workflow_id = ? AND step_id = ?").get(row.id, step.step_id) as { status: StepStatus } | null;
    if (!currentRow || currentRow.cancel_requested_at || currentRow.status === "failed" || currentRow.status === "cancelled" || currentStep?.status !== "dispatching") {
      this.db.run("UPDATE workflow_steps SET status = 'cancelled', updated_at = ? WHERE workflow_id = ? AND step_id = ? AND status = 'dispatching'", [Date.now(), row.id, step.step_id]);
      this.event(row.id, "step.cancelled", step.step_id, { reason: "dispatch_closed" });
      return;
    }
    // The claim incremented `attempt`; keep the in-memory row in sync so completion
    // and retry handling target the attempt that was actually dispatched.
    step = { ...step, status: "dispatching", attempt,deadline_at:deadline };
    const definition = this.definitionOf(ctx, row);
    const definitionStep = this.stepDefinition(definition, step);
    this.db.run(
      "INSERT INTO workflow_attempts (workflow_id, step_id, attempt, job_id, status, started_at) VALUES (?, ?, ?, NULL, 'dispatching', ?)",
      [row.id, step.step_id, attempt, Date.now()],
    );
    this.event(row.id, "step.dispatched", step.step_id, { attempt, op: step.op });
    const beforeDispatch = this.db.query("SELECT status, cancel_requested_at FROM workflows WHERE id = ?").get(row.id) as { status: string; cancel_requested_at: number | null } | null;
    const stepBeforeDispatch = this.db.query("SELECT status FROM workflow_steps WHERE workflow_id = ? AND step_id = ?").get(row.id, step.step_id) as { status: StepStatus } | null;
    if (!beforeDispatch || beforeDispatch.cancel_requested_at || beforeDispatch.status === "failed" || beforeDispatch.status === "cancelled" || stepBeforeDispatch?.status !== "dispatching") {
      this.db.run("UPDATE workflow_steps SET status = 'cancelled', updated_at = ? WHERE workflow_id = ? AND step_id = ? AND status = 'dispatching'", [Date.now(), row.id, step.step_id]);
      this.event(row.id, "step.cancelled", step.step_id, { reason: "dispatch_closed" });
      return;
    }
    let result: ToolResult | undefined;
    let admitting = false;
    try {
      const liveCtx = await this.authorizeBackground(row, WORKFLOW_OPS[step.op].scope === "write" ? "bridge.write" : "bridge.read");
      this.checkPrerequisites(row,definition,step);
      const resolvedArgs = substituteReferences(definitionStep.args,
        ref => this.referenceValue(liveCtx, row, definition, ref)) as Record<string, unknown>;
      const tool = this.deps.tools.get(step.op);
      if (!tool) throw new ToolError(`Unsupported operation ${step.op}`, "unsupported_operation");
      if ("workspace" in tool.schema && !("workspace" in resolvedArgs)) resolvedArgs.workspace = row.workspace ?? undefined;
      if ("cwd" in tool.schema && !("cwd" in resolvedArgs)) resolvedArgs.cwd = row.workspace_root ?? undefined;
      // Make the actual admission visible as one commit, not at a later pump.
      admitting = true;
      const admittedUntil = this.db.transaction(() => {
        const current = this.db.query(`SELECT deadline_at FROM workflows
          WHERE id=? AND status IN ('pending','running') AND cancel_requested_at IS NULL`)
          .get(row.id) as Pick<WorkflowRow, "deadline_at"> | null;
        if (this.closed || !current) return null;
        const admittedAt = Date.now();
        const until = Math.min(deadline, current.deadline_at ?? Infinity);
        const key = [row.id, step.step_id, attempt];
        const admitted = this.db.run(`UPDATE workflow_steps SET status='running',updated_at=?
          WHERE workflow_id=? AND step_id=? AND attempt=? AND op=? AND status='dispatching'
            AND job_id IS NULL AND cancel_requested=0 AND ended_at IS NULL AND deadline_at=?`, [admittedAt, ...key, step.op, deadline]);
        if (admitted.changes !== 1) this.requiresReconciliation();
        const recorded = this.db.run(`UPDATE workflow_attempts SET status='running' WHERE workflow_id=? AND step_id=? AND attempt=?
          AND status='dispatching' AND job_id IS NULL AND ended_at IS NULL AND error_json IS NULL AND result_json IS NULL`, key);
        const parent = this.db.run(`UPDATE workflows SET status='running',started_at=COALESCE(started_at,?),updated_at=?
          WHERE id=? AND status IN ('pending','running') AND cancel_requested_at IS NULL`, [admittedAt, admittedAt, row.id]);
        if (recorded.changes !== 1 || parent.changes !== 1) this.requiresReconciliation();
        if (Date.now() >= until) throw new UndispatchedDeadline(row);
        return until;
      }).immediate();
      admitting = false;
      if (admittedUntil === null) return;
      const parsedArgs = { ...resolvedArgs };
      const remaining = admittedUntil - Date.now();
      if (remaining <= 0) throw new UndispatchedDeadline(row);
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new ToolError("Step dispatch deadline exceeded", "step_dispatch_timeout")), remaining);
        timer.unref?.();
      });
      try {
        if (Date.now() >= admittedUntil) throw new UndispatchedDeadline(row);
        result = await Promise.race([this.deps.dispatch(step.op, parsedArgs, liveCtx), timeout]);
      } finally {
        if (timer) clearTimeout(timer);
      }
      await this.completeStep(ctx, row, step, null, result, result.isError ? new ToolError(result.text, "step_failed") : undefined);
    } catch (error) {
      // A rolled-back admission is not a tool failure. Do not retry it or let
      // ordinary completion rewrite the very evidence that contradicted the claim.
      if (error instanceof ArtifactReceiptConflict || (admitting && !(error instanceof UndispatchedDeadline))) {
        if (!this.closed) this.failClosed(row.id, error, step.step_id);
        return;
      }
      await this.completeStep(ctx, row, step, null, result, error || new ToolError("Step completion failed", "step_completion_failed"));
    }
  }
}
