import { stat } from "node:fs/promises";
import { z } from "zod";
import {
  errorPayload,
  resolveToolTarget,
  ToolError,
  type ToolContext,
  type ToolDef,
} from "./types.ts";
import { grepMatches, listDirectory, readTextSlice } from "./core.ts";
import { gitDiffAt, gitLogAt, gitRepoAt, gitStatusAt, repository } from "./git-inspect.ts";

const MAX_TEXT_BYTES = 64 * 1024;
const MAX_STRUCTURED_BYTES = 128 * 1024;
const TEXT_NOTICE_RESERVE = 2048;
const DEFAULT_TIMEOUT_MS = 20_000;
const MAX_TIMEOUT_MS = 60_000;
const CONCURRENCY = 4;

const workspace = z.string().optional();
const cwd = z.string().max(4096).optional();
const id = z.string().min(1).max(64).describe("Caller-chosen identifier echoed in the result.");

const operations = z.discriminatedUnion("op", [
  z.object({
    op: z.literal("read"),
    id,
    path: z.string().min(1).max(4096),
    offset: z.number().int().min(1).default(1),
    limit: z.number().int().min(1).max(500).default(120),
    max_bytes: z.number().int().min(1000).max(16_000).default(4000),
  }),
  z.object({
    op: z.literal("stat"),
    id,
    path: z.string().min(1).max(4096),
  }),
  z.object({
    op: z.literal("list"),
    id,
    path: z.string().default("."),
    limit: z.number().int().min(1).max(200).default(100),
    offset: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).default(0),
  }),
  z.object({
    op: z.literal("grep"),
    id,
    path: z.string().default("."),
    pattern: z.string().min(1),
    glob: z.string().optional(),
    max_results: z.number().int().min(1).max(100).default(50),
  }),
  z.object({
    op: z.literal("glob"),
    id,
    path: z.string().default("."),
    pattern: z.string().min(1).max(300),
    max_results: z.number().int().min(1).max(200).default(100),
    include_hidden: z.boolean().default(false),
  }),
  z.object({
    op: z.literal("git"),
    id,
    path: z.string().default("."),
    view: z.enum(["status", "log", "repo", "diff"]).default("status"),
    limit: z.number().int().min(1).max(50).default(20),
    staged: z.boolean().default(false),
    files_only: z.boolean().default(false),
    file: z.string().max(4096).optional(),
  }),
]);

// Await cancellation/cleanup before releasing a worker slot. Filesystem metadata
// calls are not universally interruptible, so the deadline is cooperative.
export async function withTimeout<T>(
  work: (signal: AbortSignal) => Promise<T>,
  ms: number,
  label: string,
): Promise<T> {
  const controller = new AbortController();
  const expires = performance.now() + ms;
  const reason = new ToolError(`operation ${label} timed out`, "timeout");
  const timer = setTimeout(() => controller.abort(reason), ms);
  try {
    const value = await work(controller.signal);
    if (controller.signal.aborted || performance.now() >= expires) throw reason;
    return value;
  } catch (error) {
    if (controller.signal.aborted || performance.now() >= expires) throw reason;
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const index = next++;
      if (index >= items.length) return;
      out[index] = await fn(items[index]!, index);
    }
  });
  await Promise.all(workers);
  return out;
}

interface OperationResult {
  structured: Record<string, unknown>;
  text: string;
}

async function readOperation(op: z.infer<typeof operations>, base: Record<string, unknown>, ctx: ToolContext, signal: AbortSignal): Promise<OperationResult> {
  const read = await readTextSlice({ ...op, workspace: base.workspace, cwd: base.cwd }, ctx, signal);
  const meta = read.structured;
  const range = meta.returned_from === meta.returned_to
    ? `line ${meta.returned_from}`
    : `lines ${meta.returned_from}-${meta.returned_to}`;
  return {
    structured: { id: op.id, ok: true, op: "read", ...meta },
    text: `## [${op.id}] read ${meta.path} (${range}/${meta.total_lines})${meta.has_more ? " more available" : ""}\n${read.text}`,
  };
}

async function statOperation(op: Extract<z.infer<typeof operations>, { op: "stat" }>, base: Record<string, unknown>, ctx: ToolContext): Promise<OperationResult> {
  const target = resolveToolTarget(ctx, { ...op, workspace: base.workspace, cwd: base.cwd }, { mustExist: true });
  const info = await stat(target.absolute);
  const type = info.isFile() ? "file" : info.isDirectory() ? "directory" : "other";
  return {
    structured: {
      id: op.id, ok: true, op: "stat", workspace: target.label, path: target.display,
      absolute_path: target.absolute, type, size_bytes: info.size,
      modified_at: info.mtime.toISOString(),
      created_at: info.birthtimeMs > 0 ? info.birthtime.toISOString() : null,
    },
    text: `## [${op.id}] stat ${target.display}: ${type}, ${info.size} bytes, modified ${info.mtime.toISOString()}`,
  };
}

async function listOperation(op: Extract<z.infer<typeof operations>, { op: "list" }>, base: Record<string, unknown>, ctx: ToolContext, signal: AbortSignal): Promise<OperationResult> {
  const target = resolveToolTarget(ctx, { ...op, workspace: base.workspace, cwd: base.cwd }, { mustExist: true });
  const { rows, total, nextOffset } = await listDirectory(target.absolute, op.limit, op.offset, signal);
  const lines = rows.map((row) => `${row.type === "dir" ? "dir " : row.type === "link" ? "link" : "file"} ${row.name}${row.type === "file" ? ` (${row.size} bytes)` : ""}`);
  return {
    structured: {
      id: op.id, ok: true, op: "list", workspace: target.label, path: target.display,
      absolute_path: target.absolute, count: rows.length, total, offset: op.offset,
      has_more: nextOffset !== null, next_offset: nextOffset, entries: rows,
    },
    text: `## [${op.id}] list ${target.display} (${rows.length}/${total} entries, offset ${op.offset})${nextOffset !== null ? `; continue with offset=${nextOffset}` : ""}\n${lines.join("\n")}`,
  };
}

async function grepOperation(
  op: Extract<z.infer<typeof operations>, { op: "grep" }>,
  base: Record<string, unknown>,
  ctx: ToolContext,
  signal: AbortSignal,
): Promise<OperationResult> {
  const result = await grepMatches({ ...op, workspace: base.workspace, cwd: base.cwd }, ctx, { signal });
  const meta = result.structured as Record<string, unknown>;
  return {
    structured: { id: op.id, ok: true, op: "grep", ...meta },
    text: `## [${op.id}] grep ${JSON.stringify(op.pattern).slice(0, 120)} in ${meta.path} (${meta.total} matches)\n${result.text}`,
  };
}

async function globOperation(
  op: Extract<z.infer<typeof operations>, { op: "glob" }>,
  base: Record<string, unknown>,
  ctx: ToolContext,
): Promise<OperationResult> {
  const target = resolveToolTarget(ctx, { ...op, workspace: base.workspace, cwd: base.cwd }, { mustExist: true });
  const rgArgs = ["rg", "--files", "-g", op.pattern, "--no-follow"];
  if (op.include_hidden) rgArgs.push("--hidden", "-g", "!.git/**");
  rgArgs.push(target.absolute);
  const proc = Bun.spawn(rgArgs, { stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (code !== 0 && code !== 1) {
    throw new ToolError(`glob failed (exit ${code}): ${stderr.trim().slice(0, 300)}`, "glob_failed");
  }
  const rawLines = stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const truncated = rawLines.length > op.max_results;
  const sliced = rawLines.slice(0, op.max_results);
  const files = target.ownerAccess
    ? sliced
    : sliced.map((abs) => {
        const prefix = target.root.endsWith("\\") || target.root.endsWith("/") ? target.root : target.root + (process.platform === "win32" ? "\\" : "/");
        return abs.toLowerCase().startsWith(prefix.toLowerCase()) ? abs.slice(prefix.length) : abs;
      });
  return {
    structured: { id: op.id, ok: true, op: "glob", path: target.display, absolute_path: target.absolute, count: files.length, truncated, files },
    text: `## [${op.id}] glob ${op.pattern} in ${target.display} (${files.length}${truncated ? "+" : ""} files)\n${files.length ? files.join("\n") : "(no matches)"}`,
  };
}

async function gitOperation(op: Extract<z.infer<typeof operations>, { op: "git" }>, base: Record<string, unknown>, ctx: ToolContext, signal: AbortSignal): Promise<OperationResult> {
  const merged = { ...op, workspace: base.workspace, cwd: base.cwd };
  const repo = await repository(merged, ctx, signal);
  if (op.view === "repo") {
    const info = await gitRepoAt(repo.cwd, signal);
    return {
      structured: { id: op.id, ok: true, op: "git", view: "repo", root: repo.root, ...info, worktree_checked: false },
      text: `## [${op.id}] git repo ${repo.root} (branch ${info.branch ?? "detached"}, ${info.head_state}, ${info.head ?? "no HEAD"})`,
    };
  }
  if (op.view === "log") {
    const log = await gitLogAt(repo.cwd, op.limit, signal);
    const lines = log.commits.map((c) => `${c.short} ${c.date?.slice(0, 10) ?? ""} ${c.author}: ${c.subject}`);
    return {
      structured: { id: op.id, ok: true, op: "git", view: "log", root: repo.root, ...log },
      text: `## [${op.id}] git log ${repo.root} (${log.commits.length} commits)\n${lines.join("\n")}`,
    };
  }
  if (op.view === "diff") {
    const diff = await gitDiffAt(repo.cwd, { staged: op.staged, files_only: op.files_only, file: op.file, limit: op.limit }, signal);
    const body = diff.mode === "stat"
      ? diff.files.map((f) => `${f.path} (+${f.added ?? "?"}/-${f.deleted ?? "?"})`).join("\n")
      : (diff as { diff?: string }).diff ?? "";
    return {
      structured: { id: op.id, ok: true, op: "git", view: "diff", root: repo.root, ...diff },
      text: `## [${op.id}] git diff ${repo.root} (${diff.files.length} files)\n${body.slice(0, 12_000) || "(no diff)"}`,
    };
  }
  const status = await gitStatusAt(repo.cwd, op.limit, signal);
  const lines = status.entries.map((entry) => `${entry.index}${entry.worktree} ${entry.path}`);
  return {
    structured: { id: op.id, ok: true, op: "git", view: "status", root: repo.root, ...status },
    text: `## [${op.id}] git status ${repo.root} (branch ${status.branch ?? "detached"}, ${status.staged} staged, ${status.unstaged} unstaged, ${status.untracked} untracked)\n${lines.join("\n")}`,
  };
}

async function runOperation(
  op: z.infer<typeof operations>,
  base: Record<string, unknown>,
  ctx: ToolContext,
  signal: AbortSignal,
): Promise<OperationResult> {
  signal.throwIfAborted();
  switch (op.op) {
    case "read": return readOperation(op, base, ctx, signal);
    case "stat": return statOperation(op, base, ctx);
    case "list": return listOperation(op, base, ctx, signal);
    case "grep": return grepOperation(op, base, ctx, signal);
    case "glob": return globOperation(op, base, ctx);
    case "git": return gitOperation(op, base, ctx, signal);
  }
}

export const inspectTools: ToolDef[] = [
  {
    name: "inspect_batch",
    title: "Inspect several paths in one call",
    scope: "read",
    readOnly: true,
    description:
      "Run up to 12 independent read-only inspections in one call: file reads, metadata, directory listings, glob file discovery, content search, and local Git status/log/repo/diff views. Each operation has its own id and its own result or error, so one failure does not abort the rest. This tool cannot execute commands or change files. Prefer it over several separate read calls.",
    schema: {
      workspace,
      cwd,
      operations: z.array(operations).min(1).max(12),
      timeout_ms: z.number().int().min(1000).max(MAX_TIMEOUT_MS).default(DEFAULT_TIMEOUT_MS),
    },
    async handler(args, ctx) {
      const started = Date.now();
      const deadline = started + Number(args.timeout_ms ?? DEFAULT_TIMEOUT_MS);
      const items = args.operations as Array<z.infer<typeof operations>>;
      if (new Set(items.map(op => op.id)).size !== items.length) {
        throw new ToolError("Batch operation IDs must be unique.", "invalid_arguments");
      }
      const results = await mapLimit(items, CONCURRENCY, async (op) => {
        try {
          const remaining = deadline - Date.now();
          if (remaining <= 0) throw new ToolError("Batch deadline elapsed before operation started.", "timeout");
          return await withTimeout((signal) => runOperation(op, args, ctx, signal), remaining, op.id);
        } catch (error) {
          const payload = errorPayload(error, true);
          return {
            structured: {
              id: op.id, ok: false, op: op.op,
              error: payload,
            },
            text: `## [${op.id}] ${op.op} failed: ${payload.code}: ${payload.message}`,
          };
        }
      });
      // Keep whole operation blocks where they fit. If a block itself is too
      // large, cut on a newline/UTF-8 boundary and say which ids were omitted.
      let text = "";
      const omitted: string[] = [];
      for (const result of results) {
        const block = result.text;
        const candidate = text ? `${text}\n\n${block}` : block;
        if (Buffer.byteLength(candidate, "utf8") <= MAX_TEXT_BYTES - TEXT_NOTICE_RESERVE) {
          text = candidate;
          continue;
        }
        if (!text && Buffer.byteLength(block, "utf8") > MAX_TEXT_BYTES - TEXT_NOTICE_RESERVE) {
          const buf = Buffer.from(block, "utf8");
          let cut = MAX_TEXT_BYTES - TEXT_NOTICE_RESERVE;
          while (cut > 0 && (buf[cut]! & 0xc0) === 0x80) cut--;
          let head = buf.subarray(0, cut).toString("utf8");
          const lastNewline = head.lastIndexOf("\n");
          if (lastNewline > 0) head = head.slice(0, lastNewline);
          text = head;
          omitted.push(`${String(result.structured.id)} (partial)`);
        } else {
          omitted.push(String(result.structured.id));
        }
      }
      const textTruncated = omitted.length > 0;
      if (textTruncated) {
        text += `\n... [batch text omitted for ${omitted.join(", ")}; operation identifiers are included; repeat those read-only operations for full text]`;
      }
      const failures = results.filter((result) => result.structured.ok === false).length;
      // Preserve one entry per ID, even when detailed payloads exceed the budget.
      const structured = results.map(r => r.structured);
      const byteSize = (v: unknown) => Buffer.byteLength(JSON.stringify(v), "utf8");
      let structuredTruncated = false;
      for (const item of structured.map((value, index) => ({ index, size: byteSize(value) })).sort((a, b) => b.size - a.size)) {
        if (byteSize(structured) <= MAX_STRUCTURED_BYTES - 1024) break;
        const previous = structured[item.index]!;
        structured[item.index] = { id: previous.id, op: previous.op, ok: previous.ok,
          detail_omitted: true, ...(previous.ok === false ? { error: { code: (previous.error as { code?: string })?.code ?? "tool_error" } } : {}) };
        structuredTruncated = true;
      }
      // A batch where every operation failed is a failure, not a success.
      return {
        text,
        structured: {
          operations: structured,
          structured_truncated: structuredTruncated,
          ok_count: results.length - failures,
          error_count: failures,
          text_truncated: textTruncated,
          elapsed_ms: Date.now() - started,
        },
        ...(failures === results.length ? { isError: true } : {}),
      };
    },
  },
];
