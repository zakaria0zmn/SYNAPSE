import { z } from "zod";
import type { BridgeConfig } from "../config.ts";
import { appendAudit } from "../db.ts";
import {
  SCOPE_BY_KIND,
  errorResult,
  fail,
  normalizeToolError,
  type ToolContext,
  type ToolDef,
  type ToolResult,
} from "./types.ts";
import { coreTools } from "./core.ts";
import { execTools } from "./exec.ts";
import { processTools } from "./process.ts";
import { agentTools } from "./agents.ts";
import { labTools } from "./lab.ts";
import { searchTools } from "./search.ts";
import { binaryTools } from "./binary.ts";
import { inspectTools } from "./inspect.ts";
import { gitTools } from "./git-inspect.ts";
import { pdfTools } from "./pdf.ts";
import { pdfEditTools } from "./pdf-edit.ts";
import { goalTools } from "./goals.ts";
import { projectTools } from "./projects.ts";
import { diagnosticsTools } from "./diagnostics.ts";
import { artifactInspectTool } from "../artifacts/inspect.ts";
import { artifactTools } from "../artifacts/manifest.ts";
import { workflowTools } from "./workflows.ts";
import { visualTools, workspaceImageReadTool } from "./visual.ts";

export const MCP_INSTRUCTIONS = `Local Bridge exposes an authorized Windows or Linux development machine.

Start with bridge_info: it reports the active access_profile, the default cwd and
the workspace shortcuts. In the "workspace" profile every path is relative to a
named workspace and absolute paths are refused. In the "owner" profile absolute
host paths are accepted, workspace is an optional shortcut, and results
report absolute_path so no path has to be guessed.

Speed & batching rules (minimize round-trips):
- Prefer inspect_batch (up to 12 reads, stats, listings, globs, greps, or git
  views in one call) and fs_read_many (up to 8 files) over sequential reads.
- Prefer fs_edit_many for multi-file edits (atomic all-or-nothing in 1 call).
- Prefer native fs_glob, git_*, grep, and project_search/symbol_lookup over shelling out.
- On Windows, pass shell="cmd" to exec for fast (~30ms) CLI one-liners.

exec is asynchronous: it returns a durable job id. Long commands (builds, tests)
must be polled with job_get using the returned next_seq. Reuse the same
idempotency_key when retrying a request so a command is never executed twice.
Prefer agent_run for multi-step coding work so the local agent can iterate.
Never assume a command failed because a poll returned "running".`;

export function buildRegistry(config: BridgeConfig): Map<string, ToolDef> {
  const map = new Map<string, ToolDef>();
  if (config.lab) {
    for (const t of labTools) map.set(t.name, t);
    return map;
  }
  for (const t of [...coreTools, ...inspectTools, artifactInspectTool, ...artifactTools, ...projectTools, ...diagnosticsTools, ...execTools, ...agentTools, ...processTools, ...searchTools, ...binaryTools]) map.set(t.name, t);
  if (config.accessProfile === "owner") for (const t of [...gitTools, ...goalTools, ...pdfTools, ...pdfEditTools, ...workflowTools, ...visualTools]) map.set(t.name, t);
  if (config.accessProfile === "workspace") map.set(workspaceImageReadTool.name, workspaceImageReadTool);
  return map;
}

const buckets = new Map<string, number[]>();
const schemaCache = new WeakMap<ToolDef, z.ZodObject<any>>();
function compiledSchema(def: ToolDef): z.ZodObject<any> {
  let cached = schemaCache.get(def);
  if (!cached) {
    cached = z.object(def.schema);
    schemaCache.set(def, cached);
  }
  return cached;
}

/** Clear per-principal rate-limit buckets. Test-only: all tests share one principal. */
export function resetRateLimits(): void {
  buckets.clear();
}

function rateLimited(sub: string, limit = 180, windowMs = 60_000): boolean {
  const now = Date.now();
  for (const [k, v] of buckets) {
    if (v.length === 0 || now - v[v.length - 1]! >= windowMs) buckets.delete(k);
  }
  const list = (buckets.get(sub) ?? []).filter((t) => now - t < windowMs);
  if (list.length >= limit) {
    buckets.set(sub, list);
    return true;
  }
  list.push(now);
  buckets.set(sub, list);
  return false;
}

export async function executeTool(
  tools: Map<string, ToolDef>,
  name: string,
  rawArgs: unknown,
  ctx: ToolContext,
): Promise<ToolResult> {
  const started = Date.now();
  const def = tools.get(name);
  if (!def) return fail(`unknown tool: ${name}`, "unknown_tool");
  const required = SCOPE_BY_KIND[def.scope];
  if (!ctx.principal.scopes.includes(required)) {
    appendAudit(ctx.db, {
      ts: started,
      subject: ctx.principal.sub,
      event: "tool.denied",
      tool: name,
      ok: false,
      detail: `missing scope ${required}`,
    });
    return fail(`forbidden: token lacks scope ${required}`, "forbidden");
  }
  if (rateLimited(ctx.principal.sub)) {
    return fail("rate limit exceeded; retry shortly", "rate_limited");
  }
  try {
    const schema = compiledSchema(def);
    const args = schema.parse(rawArgs ?? {}) as Record<string, unknown>;
    const result = await def.handler(args, ctx);
    appendAudit(ctx.db, {
      ts: started,
      subject: ctx.principal.sub,
      event: "tool.call",
      tool: name,
      workspace: typeof args.workspace === "string" ? args.workspace : undefined,
      ok: !result.isError,
      durationMs: Date.now() - started,
      detail: result.isError ? result.text.slice(0, 300) : undefined,
    });
    return result;
  } catch (error) {
    // Text stays byte-compatible with the previous format; the structured
    // payload adds a stable machine-readable code.
    const normalized = normalizeToolError(error);
    appendAudit(ctx.db, {
      ts: started,
      subject: ctx.principal.sub,
      event: "tool.error",
      tool: name,
      ok: false,
      durationMs: Date.now() - started,
      detail: normalized.text.slice(0, 500),
    });
    return errorResult(error, def.readOnly);
  }
}

export { labTools, coreTools, execTools, agentTools };
