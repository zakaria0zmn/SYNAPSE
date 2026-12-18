import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { isAbsolute } from "node:path";
import { z } from "zod";
import {
  assertExecAllowed,
  resolveToolCwd,
  SCOPE_BY_KIND,
  ToolError,
  type ToolContext,
  type ToolDef,
} from "../tools/types.ts";

export const WORKFLOW_SCHEMA_VERSION = 1;
export const MAX_STEPS = 32;
export const MAX_DEPS = 8;
export const MAX_ACTIVE_STEPS = 4;
export const MAX_ACTIVE_WORKFLOWS = 4;
export const MAX_DEFINITION_BYTES = 64 * 1024;
export const MAX_STEP_RESULT_BYTES = 16 * 1024;
export const DEFAULT_DEADLINE_MS = 60 * 60 * 1000;
export const MAX_DEADLINE_MS = 7 * 24 * 60 * 60 * 1000;
export const DEFAULT_TIMEOUT_MS = 5 * 60 * 1000;

export type WorkflowStatus = "pending" | "running" | "cancelling" | "succeeded" | "failed" | "cancelled" | "interrupted";
export type StepStatus =
  | "pending" | "ready" | "dispatching" | "running" | "succeeded" | "failed" | "blocked" | "cancelled" | "interrupted" | "unknown";

export const WORKFLOW_OPS = {
  exec: { scope: "exec", readOnly: false, job: true, fields: ["job_id", "status", "exit_code"] },
  fs_read: { scope: "read", readOnly: true, job: false, fields: ["path", "absolute_path", "version_token", "total_lines"] },
  fs_stat: { scope: "read", readOnly: true, job: false, fields: ["workspace", "path", "absolute_path", "type", "modified_at", "created_at"] },
  fs_list: { scope: "read", readOnly: true, job: false, fields: ["path", "next_offset", "has_more"] },
  grep: { scope: "read", readOnly: true, job: false, fields: ["path"] },
  git_status: { scope: "read", readOnly: true, job: false, fields: ["root", "branch", "head", "total"] },
  git_log: { scope: "read", readOnly: true, job: false, fields: ["root", "head"] },
  artifact_inspect: { scope: "read", readOnly: true, job: false, fields: ["items"] },
  artifact_register: { scope: "write", readOnly: false, job: false, fields: ["artifact_id", "source_path", "version_token", "sha256"] },
  artifact_verify: { scope: "write", readOnly: false, job: false, fields: ["artifact_id", "source_path", "version_token", "sha256"] },
  artifact_get: { scope: "read", readOnly: true, job: false, fields: ["artifact_id", "source_path", "version_token", "sha256", "verification_status"] },
} as const;

export type WorkflowOp = keyof typeof WORKFLOW_OPS;

export interface StepReference {
  step: string;
  field: string;
}

export type StepVerification =
  | { type: "file_exists"; path: string | StepReference }
  | { type: "file_sha256"; path: string | StepReference; sha256: string | StepReference }
  | { type: "artifact_verified"; artifact_id: string | StepReference };

export interface WorkflowStep {
  id: string;
  op: WorkflowOp;
  args: Record<string, unknown>;
  depends_on: string[];
  verify: StepVerification[];
  timeout_ms: number;
  retry: { max_attempts: number };
}

export interface WorkflowDefinition {
  schema_version: 1;
  name?: string;
  workspace?: string;
  cwd?: string;
  failure_policy: "stop" | "continue";
  deadline_ms: number;
  steps: WorkflowStep[];
}

export interface ValidatedWorkflow {
  definition: WorkflowDefinition;
  fingerprint: string;
  workspace: string | null;
  workspace_root: string;
  cwd_input: string;
  binding_root: string;
  display_name: string;
  warnings: string[];
}

export interface ValidationIssue {
  code: string;
  step_id?: string;
  message: string;
}

const refSchema = z.object({ step: z.string().min(1).max(64), field: z.string().min(1).max(80) }).strict();
const verifySchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("file_exists"), path: z.union([z.string(), refSchema]) }),
  z.object({ type: z.literal("file_sha256"), path: z.union([z.string(), refSchema]), sha256: z.union([z.string().regex(/^[a-fA-F0-9]{64}$/), refSchema]) }),
  z.object({ type: z.literal("artifact_verified"), artifact_id: z.union([z.string().regex(/^art_[a-f0-9]{24}$/), refSchema]) }),
]);

const baseStepSchema = z.object({
  id: z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/, "Step id must start with a lowercase letter and contain lowercase letters, digits, _ or -"),
  op: z.enum(Object.keys(WORKFLOW_OPS) as [WorkflowOp, ...WorkflowOp[]]),
  args: z.record(z.string(), z.unknown()).default({}),
  depends_on: z.array(z.string().min(1).max(64)).max(MAX_DEPS).default([]),
  verify: z.array(verifySchema).max(8).default([]),
  timeout_ms: z.number().int().min(1000).max(900_000).default(DEFAULT_TIMEOUT_MS),
  retry: z.object({ max_attempts: z.number().int().min(1).max(3) }).strict().default({ max_attempts: 1 }),
}).strict();

const definitionSchema = z.object({
  schema_version: z.literal(1),
  name: z.string().max(120).optional(),
  workspace: z.string().min(1).max(120).optional(),
  cwd: z.string().min(1).max(4096).optional(),
  failure_policy: z.enum(["stop", "continue"]).default("stop"),
  deadline_ms: z.number().int().min(1000).max(MAX_DEADLINE_MS).default(DEFAULT_DEADLINE_MS),
  steps: z.array(baseStepSchema).min(1).max(MAX_STEPS),
}).strict();

const execArgsSchema = z.object({
  command: z.string().min(1).max(8000),
  timeout_ms: z.number().int().min(1000).max(900_000).optional(),
}).strict();

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value as Record<string, unknown>).sort().map(key => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function collectRefs(value: unknown, path = ""): Array<{ ref: StepReference; path: string }> {
  const found: Array<{ ref: StepReference; path: string }> = [];
  if (Array.isArray(value)) {
    value.forEach((item, index) => found.push(...collectRefs(item, `${path}[${index}]`)));
  } else if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    if (typeof record.step === "string" && typeof record.field === "string" && Object.keys(record).length === 2) {
      found.push({ ref: { step: record.step, field: record.field }, path });
    } else {
      for (const [key, child] of Object.entries(record)) found.push(...collectRefs(child, path ? `${path}.${key}` : key));
    }
  }
  return found;
}

export function allowsReference(op: WorkflowOp | undefined, field: string): boolean {
  return !!op && ((WORKFLOW_OPS[op].fields as readonly string[]).includes(field)
    || (op === "artifact_inspect" && field.startsWith("items.")));
}

export function resolveReference(result: unknown, field: string): unknown {
  let current = result;
  for (const part of field.split(".")) {
    if (Array.isArray(current) && /^\d+$/.test(part)) current = current[Number(part)];
    else if (current && typeof current === "object") current = (current as Record<string, unknown>)[part];
    else return undefined;
  }
  return current;
}

export function substituteReferences(value: unknown, lookup: (ref: StepReference) => unknown): unknown {
  if (Array.isArray(value)) return value.map(item => substituteReferences(item, lookup));
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    if (typeof record.step === "string" && typeof record.field === "string" && Object.keys(record).length === 2) {
      const resolved = lookup({ step: record.step, field: record.field });
      if (resolved === undefined) throw new ToolError(`Unresolved workflow reference ${record.step}.${record.field}`, "workflow_reference_unresolved");
      return resolved;
    }
    return Object.fromEntries(Object.entries(record).map(([key, child]) => [key, substituteReferences(child, lookup)]));
  }
  return value;
}

export function ancestorsOf(steps: Map<string, WorkflowStep>, id: string): Set<string> {
  const out = new Set<string>();
  const visit = (stepId: string) => {
    for (const dep of steps.get(stepId)?.depends_on ?? []) {
      if (out.has(dep)) continue;
      out.add(dep);
      visit(dep);
    }
  };
  visit(id);
  return out;
}

function zodIssues(error: z.ZodError): ValidationIssue[] {
  return error.issues.map(issue => ({
    code: "invalid_arguments",
    message: `${issue.path.join(".") || "definition"}: ${issue.message}`,
  }));
}

export function validateWorkflow(
  ctx: ToolContext,
  tools: Map<string, ToolDef>,
  raw: unknown,
): { valid: boolean; errors: ValidationIssue[]; warnings: string[]; value?: ValidatedWorkflow } {
  const errors: ValidationIssue[] = [];
  const warnings: string[] = [];
  if (ctx.config.accessProfile !== "owner") {
    return { valid: false, errors: [{ code: "forbidden", message: "Workflows are owner-only until workspace-profile execution is qualified" }], warnings };
  }
  const parsed = definitionSchema.safeParse(raw);
  if (!parsed.success) return { valid: false, errors: zodIssues(parsed.error), warnings };
  const definition = parsed.data as WorkflowDefinition;
  const encoded = JSON.stringify(definition);
  if (Buffer.byteLength(encoded) > MAX_DEFINITION_BYTES) {
    errors.push({ code: "workflow_too_large", message: `Definition exceeds ${MAX_DEFINITION_BYTES} bytes` });
  }

  const steps = new Map<string, WorkflowStep>();
  for (const step of definition.steps) {
    if (steps.has(step.id)) errors.push({ code: "duplicate_step_id", step_id: step.id, message: "Duplicate step id" });
    steps.set(step.id, step);
  }
  for (const step of definition.steps) {
    if (step.depends_on.includes(step.id)) errors.push({ code: "self_dependency", step_id: step.id, message: "Step cannot depend on itself" });
    if (new Set(step.depends_on).size !== step.depends_on.length) errors.push({ code: "duplicate_dependency", step_id: step.id, message: "Duplicate dependency" });
    for (const dep of step.depends_on) {
      if (!steps.has(dep)) errors.push({ code: "unknown_dependency", step_id: step.id, message: `Unknown dependency ${dep}` });
    }
  }

  // Cycle detection (Kahn).
  const indegree = new Map<string, number>();
  const children = new Map<string, string[]>();
  for (const step of definition.steps) indegree.set(step.id, step.depends_on.length);
  for (const step of definition.steps) for (const dep of step.depends_on) children.set(dep, [...(children.get(dep) ?? []), step.id]);
  const queue = [...indegree.entries()].filter(([, degree]) => degree === 0).map(([id]) => id);
  let visited = 0;
  while (queue.length) {
    const id = queue.shift()!;
    visited++;
    for (const child of children.get(id) ?? []) {
      const degree = (indegree.get(child) ?? 0) - 1;
      indegree.set(child, degree);
      if (degree === 0) queue.push(child);
    }
  }
  if (visited !== definition.steps.length) errors.push({ code: "cycle", message: "Workflow dependency graph contains a cycle" });

  for (const step of definition.steps) {
    const operation = WORKFLOW_OPS[step.op];
    if (!operation) {
      errors.push({ code: "unsupported_operation", step_id: step.id, message: `Unsupported operation ${step.op}` });
      continue;
    }
    const refs = collectRefs(step.args);
    // Only a schema placeholder: resolution and the receiving tool still validate
    // the actual digest. This value is never persisted or used for execution.
    const argsForValidation = step.op !== "exec" && refs.length
      ? substituteReferences(step.args, ref => ref.field === "sha256" ? "0".repeat(64) : "__workflow_ref__")
      : step.args;
    if (step.op === "exec") {
      const args = execArgsSchema.safeParse(step.args);
      if (!args.success) errors.push(...zodIssues(args.error).map(issue => ({ ...issue, step_id: step.id })));
    } else {
      const tool = tools.get(step.op);
      if (!tool) errors.push({ code: "unsupported_operation", step_id: step.id, message: `Tool ${step.op} is not registered` });
      else {
        const parsedArgs = z.object(tool.schema).strict().safeParse(argsForValidation);
        if (!parsedArgs.success) errors.push(...zodIssues(parsedArgs.error).map(issue => ({ ...issue, step_id: step.id })));
      }
      if ("workspace" in step.args || "cwd" in step.args) {
        errors.push({ code: "invalid_arguments", step_id: step.id, message: "Workspace/cwd belong at workflow level, not step level" });
      }
    }
    if (step.retry.max_attempts > 1 && (!operation.readOnly || step.op === "exec")) {
      errors.push({ code: "invalid_retry", step_id: step.id, message: "Automatic retry is limited to read-only operations" });
    }
    const requiredScope = SCOPE_BY_KIND[operation.scope as keyof typeof SCOPE_BY_KIND];
    if (requiredScope && !ctx.principal.scopes.includes(requiredScope)) {
      errors.push({ code: "forbidden", step_id: step.id, message: `Workflow step requires ${requiredScope} authorization` });
    }
    if (step.verify.length && !ctx.principal.scopes.includes("bridge.read")) errors.push({code:"forbidden",step_id:step.id,message:"Verification requires bridge.read"});
    if (step.op === "exec" && refs.length) {
      errors.push({ code: "unsafe_reference", step_id: step.id, message: "Exec commands cannot interpolate workflow results" });
    }
    const ancestors = ancestorsOf(steps, step.id);
    for (const { ref } of refs) {
      const sourceOp = steps.get(ref.step)?.op;
      const allowed = allowsReference(sourceOp, ref.field);
      if (!steps.has(ref.step)) errors.push({ code: "unknown_reference", step_id: step.id, message: `Unknown reference step ${ref.step}` });
      else if (!ancestors.has(ref.step)) errors.push({ code: "reference_not_ancestor", step_id: step.id, message: `Reference ${ref.step}.${ref.field} is not an ancestor dependency` });
      else if (!allowed) {
        errors.push({ code: "reference_field_not_allowed", step_id: step.id, message: `Reference field ${ref.step}.${ref.field} is not allowlisted` });
      }
    }
    for (const verification of step.verify) {
      for (const ref of collectRefs(verification).map(item => item.ref)) {
        const sourceOp = steps.get(ref.step)?.op;
        const allowed = allowsReference(sourceOp, ref.field);
        if (!steps.has(ref.step)) errors.push({ code: "unknown_reference", step_id: step.id, message: `Unknown verification reference ${ref.step}` });
        else if (!ancestors.has(ref.step)) errors.push({ code: "reference_not_ancestor", step_id: step.id, message: `Verification reference ${ref.step}.${ref.field} is not an ancestor dependency` });
        else if (!allowed) errors.push({ code: "reference_field_not_allowed", step_id: step.id, message: `Verification reference field ${ref.step}.${ref.field} is not allowlisted` });
      }
      if (verification.type === "file_exists" && typeof verification.path === "string" && !verification.path.trim()) {
        errors.push({ code: "invalid_verification", step_id: step.id, message: "file_exists requires a path" });
      }
      if (verification.type === "file_sha256") {
        if (typeof verification.path === "string" && !verification.path.trim()) errors.push({ code: "invalid_verification", step_id: step.id, message: "file_sha256 requires a path" });
        if (typeof verification.sha256 === "string" && !/^[a-fA-F0-9]{64}$/.test(verification.sha256)) errors.push({ code: "invalid_verification", step_id: step.id, message: "file_sha256 requires a 64-character checksum" });
      }
    }
  }

  let cwd;
  try {
    cwd = resolveToolCwd(ctx, { workspace: definition.workspace, cwd: definition.cwd });
    if (definition.steps.some(step => step.op === "exec")) assertExecAllowed(ctx, cwd);
  } catch (error) {
    errors.push({ code: "unauthorized_workspace", message: error instanceof Error ? error.message : String(error) });
  }
  if (!definition.steps.some(step => step.op === "exec")) {
    // Still resolve the workflow root for owner-absolute and workspace modes.
    try { cwd ??= resolveToolCwd(ctx, { workspace: definition.workspace, cwd: definition.cwd }); } catch { /* already reported */ }
  }

  if (errors.length || !cwd) return { valid: false, errors, warnings };
  const normalized = definition as WorkflowDefinition;
  let bindingRoot:string, executionCwd:string;
  try {
    executionCwd=realpathSync.native(cwd.absolute);
    bindingRoot=realpathSync.native(definition.workspace ? ctx.config.workspaces[definition.workspace]!.path : definition.cwd && isAbsolute(definition.cwd) ? executionCwd : ctx.config.defaultCwd);
  } catch {return {valid:false,errors:[{code:"unauthorized_workspace",message:"Workflow working directory or binding root is unavailable"}],warnings};}
  const fingerprint = createHash("sha256").update(canonical({
    schema_version: normalized.schema_version,
    workspace_root: executionCwd,
    binding_root: bindingRoot,
    definition: normalized,
  })).digest("hex");
  return {
    valid: true,
    errors,
    warnings,
    value: {
      definition: normalized,
      fingerprint,
      workspace: definition.workspace ?? null,
      workspace_root: executionCwd,
      cwd_input: executionCwd,
      binding_root: bindingRoot,
      display_name: normalized.name || `workflow-${fingerprint.slice(0, 12)}`,
      warnings,
    },
  };
}

export function validateDefinitionsOrThrow(value: ReturnType<typeof validateWorkflow>): ValidatedWorkflow {
  if (!value.valid || !value.value) {
    throw new ToolError(value.errors.map(error => error.message).join("; ") || "Invalid workflow", "invalid_workflow");
  }
  return value.value;
}
