import { z } from "zod";
import { createHash, randomUUID } from "node:crypto";
import { readdir, readFile, stat, lstat, writeFile, mkdir, rename, rm, unlink, open, realpath } from "node:fs/promises";
import { existsSync, type Stats } from "node:fs";
import { basename, dirname, join, parse, resolve } from "node:path";
import { claimKv, clearKvIfValue, getKv, setKv } from "../db.ts";
import {
  assertWritable,
  ok,
  errorPayload,
  resolveToolTarget,
  ToolError,
  type ResolvedToolTarget,
  type ToolContext,
  type ToolDef,
  type ToolResult,
} from "./types.ts";

/**
 * Workspace names are required in the workspace profile and optional shortcuts
 * in the owner profile; `resolveToolTarget` enforces the difference at runtime.
 */
const workspace = z
  .string()
  .optional()
  .describe(
    "Workspace name from bridge_info. Required in the workspace profile; an optional shortcut root in the owner profile.",
  );

const cwd = z
  .string()
  .optional()
  .describe(
    "Optional working directory. Workspace profile: relative to the workspace root. Owner profile: absolute, or relative to the shortcut root or default cwd.",
  );

/** lstat keeps dangling links visible: they exist as directory entries. */
async function entryExists(p: string): Promise<boolean> {
  try {
    await lstat(p);
    return true;
  } catch {
    return false;
  }
}

/** Compare absolute paths across case and trailing-separator differences. */
function normalizeForCompare(p: string): string {
  const abs = resolve(p);
  const root = parse(abs).root;
  let trimmed = abs;
  while (trimmed.length > root.length && /[\\/]$/.test(trimmed)) trimmed = trimmed.slice(0, -1);
  return process.platform === "win32" ? trimmed.toLowerCase() : trimmed;
}

function samePath(a: string, b: string): boolean {
  return normalizeForCompare(a) === normalizeForCompare(b);
}

/** Drive roots and UNC share roots are filesystem roots, not deletable paths. */
function isFilesystemRoot(p: string): boolean {
  const abs = resolve(p);
  return samePath(parse(abs).root, abs);
}

/** Throws a structured `path_not_found` when the entry itself is absent. */
async function requireEntry(target: ResolvedToolTarget): Promise<Stats> {
  try {
    return await lstat(target.absolute);
  } catch {
    throw new ToolError(`path not found: ${target.display}`, "path_not_found");
  }
}

const pendingWrite = JSON.stringify({ v: 3, state: "pending" });

function unknownWriteOutcome(): ToolError {
  return new ToolError(
    "This write may have changed the file, but no completed receipt exists. Inspect the file before using a new idempotency key. This key will not write the file again.",
    "write_outcome_unknown",
  );
}

interface StoredWrite {
  v: 2;
  result: ToolResult;
}

/**
 * Idempotent replays return the original stored result (including the original
 * byte count). Values written by earlier builds are plain path strings and stay
 * readable.
 */
function replayWrite(stored: string, content: string): ToolResult {
  if (stored === pendingWrite) throw unknownWriteOutcome();
  try {
    const parsed = JSON.parse(stored) as StoredWrite;
    if (parsed && parsed.v === 2 && parsed.result && typeof parsed.result.text === "string") {
      const structured = (parsed.result.structured ?? {}) as Record<string, unknown>;
      // ok() re-renders text from the merged structured value so both agree.
      return ok({ ...structured, deduplicated: true });
    }
  } catch {
    /* legacy value: a bare path string */
  }
  return ok({ deduplicated: true, path: stored, bytes: Buffer.byteLength(content, "utf8") });
}

export function contentVersion(data: Buffer | string): string {
  return "sha256:" + createHash("sha256").update(data).digest("hex");
}

import { assertNoUnresolvedPublication, writeFileAtomic, withFileMutationLock } from "./atomic-write.ts";

// Serialize in-process check-and-write sequences per path. This does not lock
// out other processes, so if_version remains a best-effort concurrent-change
// guard rather than a database-grade CAS.
const pathWriteLocks = new Map<string, Promise<void>>();

async function withPathWriteLock<T>(path: string, task: () => Promise<T>): Promise<T> {
  const key = process.platform === "win32" ? path.toLowerCase() : path;
  const prior = pathWriteLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => { release = resolve; });
  const tail = prior.then(() => current);
  pathWriteLocks.set(key, tail);
  await prior;
  try {
    return await task();
  } finally {
    release();
    if (pathWriteLocks.get(key) === tail) pathWriteLocks.delete(key);
  }
}

/**
 * Atomic replace renames over the leaf entry. If the leaf is a symlink, write
 * through to its target instead of silently turning the link into a file.
 */
async function resolveLeafWriteTarget(path: string): Promise<string> {
  try {
    const info = await lstat(path);
    if (info.isSymbolicLink()) return await realpath(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") throw error;
  }
  return path;
}

async function currentVersion(path: string): Promise<string | null> {
  try {
    const info = await stat(path);
    if (!info.isFile()) throw new ToolError("Expected a regular file", "not_file");
    if (info.size > 16 * 1024 * 1024) throw new ToolError("file is too large for a version check", "file_too_large");
    return contentVersion(await readFile(path));
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return null;
    throw error;
  }
}

export async function readTextSlice(args: Record<string, unknown>, ctx: ToolContext, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const target = resolveToolTarget(ctx, args, { mustExist: true });
  const info = await stat(target.absolute);
  if (!info.isFile()) throw new ToolError("Expected a regular file", "not_file");
  if (info.size > 5 * 1024 * 1024) throw new ToolError(`file is ${info.size} bytes; limit is 5 MB`, "file_too_large");
  const buf = await readFile(target.absolute, { signal });
  signal?.throwIfAborted();
  if (buf.subarray(0, 8192).includes(0)) throw new ToolError("binary file; read not supported", "binary_file");
  const text = buf.toString("utf8");
  const lines = text.split(/\r?\n/);
  const offset = Number(args.offset ?? 1);
  const limit = Number(args.limit ?? 400);
  const maxBytes = Number(args.max_bytes ?? 180_000);
  const picked: string[] = [];
  let bytes = 0;
  let lastLine = offset - 1;
  for (let i = offset - 1; i < lines.length && picked.length < limit; i++) {
    const line = `${i + 1}: ${lines[i]}`;
    const lineBytes = Buffer.byteLength(line, "utf8") + 1;
    if (bytes + lineBytes > maxBytes) break;
    picked.push(line);
    bytes += lineBytes;
    lastLine = i + 1;
  }
  const hasMore = lastLine < lines.length;
  return {
    text: picked.join("\n") + (hasMore ? `\n... [truncated at line ${lastLine}; file has ${lines.length} lines]` : ""),
    structured: {
      workspace: target.label,
      path: target.display,
      absolute_path: target.absolute,
      total_lines: lines.length,
      returned_from: offset,
      returned_to: lastLine,
      has_more: hasMore,
      size: info.size,
      version_token: contentVersion(buf),
    },
  };
}

export interface DirectoryRow {
  name: string;
  type: "dir" | "link" | "file";
  size: number;
  modified: string;
}

/** One directory level with per-entry stats, bounded before sorting. */
export async function listDirectory(path: string, limit: number, offset = 0, signal?: AbortSignal): Promise<{ rows: DirectoryRow[]; total: number; nextOffset: number | null }> {
  signal?.throwIfAborted();
  const entries = await readdir(path, { withFileTypes: true });
  signal?.throwIfAborted();
  entries.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) ||
    a.name.localeCompare(b.name) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const rows: DirectoryRow[] = [];
  for (const entry of entries.slice(offset, offset + limit)) {
    signal?.throwIfAborted();
    const full = join(path, entry.name);
    let size = 0;
    let mtime = 0;
    try {
      const s = entry.isSymbolicLink() ? await lstat(full) : await stat(full);
      size = s.size;
      mtime = s.mtimeMs;
    } catch {
      /* inaccessible entry */
    }
    rows.push({
      name: entry.name,
      type: entry.isDirectory() ? "dir" : entry.isSymbolicLink() ? "link" : "file",
      size,
      modified: new Date(mtime).toISOString(),
    });
  }
  signal?.throwIfAborted();
  return { rows, total: entries.length, nextOffset: offset + rows.length < entries.length ? offset + rows.length : null };
}

async function readCapped(
  stream: ReadableStream<Uint8Array>,
  cap: number,
  onLimit: () => void,
): Promise<Buffer> {
  const reader = stream.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > cap) {
        onLimit();
        break;
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    try { await reader.cancel(); } catch { /* stream already closed */ }
  }
  return Buffer.concat(chunks);
}

export async function grepMatches(
  args: Record<string, unknown>,
  ctx: ToolContext,
  opts: { timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<ToolResult> {
  opts.signal?.throwIfAborted();
  const target = resolveToolTarget(ctx, args, { mustExist: true });
  const argv = [
    "rg",
    "--line-number",
    "--with-filename",
    "--no-heading",
    "--color",
    "never",
    "--max-columns",
    "300",
    "--no-config",
    "--no-follow",
    "-e",
    String(args.pattern),
  ];
  if (args.glob) argv.push("-g", String(args.glob));
  argv.push("--", target.absolute);
  const proc = Bun.spawn({
    cmd: argv,
    ...(existsSync(target.root) ? { cwd: target.root } : {}),
    stdout: "pipe",
    stderr: "pipe",
  });
  const timeoutMs = Math.max(1, Math.min(opts.timeoutMs ?? 15_000, 60_000));
  let timedOut = false;
  let overLimit = false;
  let aborted = false;
  const stop = () => { try { proc.kill(); } catch { /* already exited */ } };
  const timer = setTimeout(() => { timedOut = true; stop(); }, timeoutMs);
  const onAbort = () => { aborted = true; stop(); };
  opts.signal?.addEventListener("abort", onAbort, { once: true });
  let stdout: Buffer;
  let stderr: Buffer;
  try {
    [stdout, stderr] = await Promise.all([
      readCapped(proc.stdout, 8 * 1024 * 1024, () => { overLimit = true; stop(); }),
      readCapped(proc.stderr, 64 * 1024, () => { stop(); }),
    ]);
    await proc.exited;
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener("abort", onAbort);
  }
  if (timedOut) throw new ToolError(`ripgrep timed out after ${timeoutMs} ms`, "timeout");
  if (aborted) throw new ToolError("search was cancelled by the caller", "timeout");
  if (overLimit) throw new ToolError("ripgrep output exceeded 8 MiB; narrow the pattern, path, or glob", "grep_output_limit");
  if (proc.exitCode !== 0 && proc.exitCode !== 1) {
    throw new ToolError(`ripgrep failed: ${stderr.toString("utf8").slice(0, 500)}`, "rg_failed");
  }
  const lines = stdout.toString("utf8").split(/\r?\n/).filter(Boolean);
  const max = Number(args.max_results ?? 200);
  const root = target.root;
  const normRoot = root.replaceAll("\\", "/").replace(/\/+$/, "") + "/";
  const normRootLower = normRoot.toLowerCase();
  const stripRoot = (line: string) => {
    const fwd = line.replaceAll("\\", "/");
    const match = process.platform === "win32" ? fwd.toLowerCase().startsWith(normRootLower) : fwd.startsWith(normRoot);
    return match ? fwd.slice(normRoot.length) : fwd;
  };
  // Owner results keep absolute paths; workspace results stay workspace-relative.
  const shown = lines.slice(0, max).map((line) => (target.ownerAccess ? line : stripRoot(line)));
  return {
    text: shown.join("\n") + (lines.length > max ? `\n... [${lines.length - max} more matches]` : ""),
    structured: {
      workspace: target.label,
      path: target.display,
      absolute_path: target.absolute,
      matches: shown.length,
      total: lines.length,
      truncated: lines.length > max,
    },
  };
}

export const coreTools: ToolDef[] = [
  {
    name: "bridge_info",
    title: "Bridge information",
    description:
      "Return gateway capabilities: active access profile, workspaces (or shortcuts), tools, agents, and usage rules. Call this first in a new conversation.",
    scope: "read",
    readOnly: true,
    schema: {},
    async handler(_args, ctx) {
      const owner = ctx.config.accessProfile === "owner";
      const workspaces = Object.entries(ctx.config.workspaces).map(([name, w]) => ({
        name,
        description: w.description ?? null,
        path: w.path,
        readOnly: Boolean(w.readOnly),
        allowExec: w.allowExec !== false,
      }));
      const agents = Object.entries(ctx.config.agents).map(([name, a]) => ({ name, command: a.command }));
      const jobStats = ctx.engine.stats();
      const structured = {
        name: "local-bridge",
        version: "0.1.0",
        principal: { sub: ctx.principal.sub, scopes: ctx.principal.scopes, kind: ctx.principal.kind },
        access_profile: owner ? "owner" : "workspace",
        default_cwd: owner ? ctx.config.defaultCwd : null,
        workspaces,
        shortcuts: owner ? workspaces.map((w) => ({ name: w.name, path: w.path })) : [],
        agents,
        jobs: jobStats,
        rules: owner
          ? [
              "Owner profile: absolute paths on any drive are accepted; relative paths resolve against cwd, then a named shortcut, then default_cwd.",
              "workspace is optional here and is only a shortcut root; readOnly/allowExec/denyPatterns are not enforced.",
              "Every result reports absolute_path so no path has to be guessed.",
              "exec returns a durable job id. Poll job_get with job_id and since_seq until status is terminal.",
              "Reuse idempotency_key when retrying exec or fs_write to avoid duplicate effects.",
              "Long builds: pass wait_ms=8000, then poll. Do not re-run a command because a response was slow.",
            ]
          : [
              "All paths are relative to a named workspace; absolute paths are rejected.",
              "exec returns a durable job id. Poll job_get with job_id and since_seq until status is terminal.",
              "Reuse idempotency_key when retrying exec or fs_write to avoid duplicate effects.",
              "Long builds: pass wait_ms=8000, then poll. Do not re-run a command because a response was slow.",
            ],
      };
      return ok(structured);
    },
  },
  {
    name: "fs_list",
    title: "List directory",
    description:
      "List entries in a directory (one level). Includes type, size, and modified time. Owner profile accepts absolute paths and reports absolute_path.",
    scope: "read",
    readOnly: true,
    schema: {
      workspace,
      cwd,
      path: z.string().default(".").describe("Directory relative to the workspace root, or absolute in the owner profile."),
      limit: z.number().int().min(1).max(500).default(500).describe("Maximum entries to return."),
      offset: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).default(0).describe("Zero-based entry offset; use next_offset to continue. Directory must remain unchanged for consistent pages."),
    },
    async handler(args, ctx) {
      const target = resolveToolTarget(ctx, args, { mustExist: true });
      const offset = Number(args.offset ?? 0);
      const { rows, total, nextOffset } = await listDirectory(target.absolute, Number(args.limit), offset);
      const lines = rows.map((row) => {
        const kind = row.type === "dir" ? "d" : row.type === "link" ? "l" : "f";
        return `${kind}\t${row.size}\t${row.modified}\t${row.name}`;
      });
      const header = `${target.label}:${target.display} — ${rows.length}/${total} entries (offset ${offset})${nextOffset !== null ? `; continue with offset=${nextOffset}` : ""}`;
      return ok({
        workspace: target.label,
        path: target.display,
        absolute_path: target.absolute,
        count: rows.length,
        total,
        offset,
        has_more: nextOffset !== null,
        next_offset: nextOffset,
        entries: rows,
      }, [header, ...lines].join("\n"));
    },
  },
  {
    name: "fs_read",
    title: "Read file",
    description:
      "Read a UTF-8 text file with line numbers. Use offset/limit for large files. Max 5 MB read, 200 KB returned per call.",
    scope: "read",
    readOnly: true,
    schema: {
      workspace,
      cwd,
      path: z.string().describe("File path relative to the workspace root, or absolute in the owner profile."),
      offset: z.number().int().min(1).default(1).describe("First line number (1-based)."),
      limit: z.number().int().min(1).max(4000).default(400).describe("Maximum lines to return."),
      max_bytes: z.number().int().min(1000).max(200_000).default(180_000),
    },
    async handler(args, ctx) {
      return readTextSlice(args, ctx);
    },
  },
  {
    name: "fs_stat",
    title: "Inspect file or directory metadata",
    description: "Return type, size and timestamps for one path without reading its contents. Resolves paths using the current access profile.",
    scope: "read",
    readOnly: true,
    schema: { workspace, cwd, path: z.string().min(1).max(4096) },
    async handler(args, ctx) {
      const target = resolveToolTarget(ctx, args, { mustExist: true });
      const info = await stat(target.absolute);
      return ok({
        workspace: target.label, path: target.display, absolute_path: target.absolute,
        type: info.isFile() ? "file" : info.isDirectory() ? "directory" : "other",
        size_bytes: info.size,
        modified_at: info.mtime.toISOString(),
        created_at: info.birthtimeMs > 0 ? info.birthtime.toISOString() : null,
      });
    },
  },
  {
    name: "fs_read_many",
    title: "Read several text files together",
    description: "Read up to eight UTF-8 text files or line slices in one request. Each file uses the existing path checks and has its own result or error. A failed file does not abort the others.",
    scope: "read",
    readOnly: true,
    schema: {
      workspace,
      cwd,
      files: z.array(z.object({
        path: z.string().min(1).max(4096),
        offset: z.number().int().min(1).default(1),
        limit: z.number().int().min(1).max(500).default(120),
      })).min(1).max(8),
      max_bytes_per_file: z.number().int().min(1000).max(16_000).default(4000),
    },
    async handler(args, ctx) {
      const results = [];
      const blocks: string[] = [];
      for (const file of args.files as Array<{ path: string; offset: number; limit: number }>) {
        try {
          const read = await readTextSlice({ ...file, workspace: args.workspace, cwd: args.cwd, max_bytes: args.max_bytes_per_file }, ctx);
          results.push({ ok: true, requested_path: file.path, ...read.structured, text: read.text });
          const range = `lines ${read.structured.returned_from}-${read.structured.returned_to} of ${read.structured.total_lines}`;
          blocks.push(`## ${file.path} (${range})${read.structured.has_more ? " [has more]" : ""}\n${read.text}`);
        } catch (error) {
          const e = errorPayload(error, true);
          results.push({ ok: false, requested_path: file.path, error: e });
          blocks.push(`## ${file.path} [error: ${e.code}] ${e.message}`);
        }
      }
      return ok({ files: results }, blocks.join("\n\n"));
    },
  },
  {
    name: "fs_write",
    title: "Write file",
    description:
      "Create, overwrite, or append a UTF-8 text file. Parent directories are created. Retry with the same idempotency_key: a completed write replays its result; an interrupted write may require inspecting the file.",
    scope: "write",
    readOnly: false,
    schema: {
      workspace,
      cwd,
      path: z.string(),
      content: z.string().describe("Full content to write. Max 4 MB."),
      mode: z.enum(["create", "overwrite", "append"]).default("create"),
      if_version: z.string().min(1).max(100).optional()
        .describe("Overwrite only: the version_token from fs_read. Fails if the file changed; use 'absent' to require a missing file."),
      idempotency_key: z.string().min(8).max(200).optional(),
    },
    async handler(args, ctx) {
      const target = resolveToolTarget(ctx, args);
      assertWritable(ctx, target);
      const content = String(args.content ?? "");
      if (Buffer.byteLength(content, "utf8") > 4 * 1024 * 1024) throw new ToolError("content exceeds 4 MB", "too_large");
      const mode = String(args.mode ?? "create");
      const key = args.idempotency_key ? `fs:${target.label}:${args.idempotency_key}` : null;
      if (key) {
        const prev = getKv(ctx.db, key);
        if (prev !== null) return replayWrite(prev, content);
        // Claim synchronously before any await so two same-key requests cannot
        // both pass the receipt check and race into the file write.
        if (!claimKv(ctx.db, key, pendingWrite)) {
          const raced = getKv(ctx.db, key);
          if (raced !== null) return replayWrite(raced, content);
          throw unknownWriteOutcome();
        }
      }
      let stage: "pre" | "write" | "done" = "pre";
      try {
        return await withPathWriteLock(target.absolute, () => withFileMutationLock(target.absolute, async () => {
          await assertNoUnresolvedPublication(await resolveLeafWriteTarget(target.absolute));
          const ifVersion = args.if_version === undefined ? null : String(args.if_version);
          if (ifVersion !== null) {
            if (mode !== "overwrite") throw new ToolError("if_version is only supported with mode=overwrite", "invalid_arguments");
            const current = await currentVersion(target.absolute);
            if (current === null) {
              if (ifVersion !== "absent") {
                throw new ToolError(`version mismatch: ${target.display} does not exist; pass if_version=absent to create it`, "version_mismatch");
              }
            } else if (ifVersion === "absent" || current !== ifVersion) {
              throw new ToolError(`version mismatch: ${target.display} is ${current}; re-read before overwriting`, "version_mismatch");
            }
          }
          await mkdir(dirname(target.absolute), { recursive: true });
          if (mode === "create" && (await entryExists(target.absolute))) {
            throw new ToolError("file already exists: " + target.display + " (use overwrite)", "exists");
          }
          const destination = mode === "overwrite"
            ? await resolveLeafWriteTarget(target.absolute)
            : target.absolute;
          stage = "write";
          if (mode === "overwrite") {
            await writeFileAtomic(destination, content);
          } else {
            await writeFile(destination, content, {
              encoding: "utf8",
              flag: mode === "append" ? "a" : "wx",
            });
          }
          stage = "done";
          const info = await stat(destination);
          const version = mode === "append"
            ? await currentVersion(destination).catch(() => null)
            : contentVersion(content);
          const result = ok({ path: target.display, absolute_path: target.absolute, bytes: info.size, mode, version_token: version });
          if (key) setKv(ctx.db, key, JSON.stringify({ v: 2, result } satisfies StoredWrite));
          return result;
        }));
      } catch (error) {
        // Exclusive create's EEXIST is a pre-write failure, even if another caller won
        // the race after our ordinary existence check. Other I/O errors may be partial.
        if (mode === "create" && (error as NodeJS.ErrnoException | undefined)?.code === "EEXIST") {
          if (key) clearKvIfValue(ctx.db, key, pendingWrite);
          throw new ToolError("file already exists: " + target.display + " (use overwrite)", "exists");
        }
        if (key) {
          // Native publication can fail after moving the original. Keep the
          // durable pending claim and preserve recovery paths on ambiguous outcomes.
          if (error instanceof ToolError && error.code === "write_outcome_unknown") throw error;
          if (stage === "pre" || (stage === "write" && mode === "overwrite")) {
            clearKvIfValue(ctx.db, key, pendingWrite);
          } else {
            throw unknownWriteOutcome();
          }
        }
        throw error;
      }
    },
  },
  {
    name: "fs_edit",
    title: "Edit file",
    description:
      "Replace an exact text fragment in a UTF-8 file. Fails if the old text is absent or appears more than once, unless replace_all is set.",
    scope: "write",
    readOnly: false,
    schema: {
      workspace,
      cwd,
      path: z.string(),
      old_text: z.string().min(1),
      new_text: z.string(),
      replace_all: z.boolean().default(false),
      if_version: z.string().min(1).max(100).optional()
        .describe("The version_token from fs_read. Fails if the file changed since it was read."),
    },
    async handler(args, ctx) {
      const target = resolveToolTarget(ctx, args, { mustExist: true });
      assertWritable(ctx, target);
      return await withPathWriteLock(target.absolute, () => withFileMutationLock(target.absolute, async () => {
        await assertNoUnresolvedPublication(await resolveLeafWriteTarget(target.absolute));
        const buf = await readFile(target.absolute);
        if (buf.byteLength > 5 * 1024 * 1024) {
          throw new ToolError(`file is ${buf.byteLength} bytes; limit is 5 MB`, "file_too_large");
        }
        if (buf.subarray(0, 8192).includes(0)) throw new ToolError("binary file; edit not supported", "binary_file");
        const before = buf.toString("utf8");
        if (!Buffer.from(before, "utf8").equals(buf)) {
          throw new ToolError("file is not valid UTF-8; edit refuses to rewrite it lossily", "invalid_encoding");
        }
        // Hash the raw bytes, matching fs_read's version_token for the same file.
        const beforeVersion = contentVersion(buf);
        if (args.if_version !== undefined && String(args.if_version) !== beforeVersion) {
          throw new ToolError(`version mismatch: ${target.display} is ${beforeVersion}; re-read before editing`, "version_mismatch");
        }
        const { after, occurrences } = applyTextEdit(before, String(args.old_text), String(args.new_text ?? ""), Boolean(args.replace_all));
        await writeFileAtomic(await resolveLeafWriteTarget(target.absolute), after);
        return ok({
          path: target.display,
          absolute_path: target.absolute,
          replacements: args.replace_all ? occurrences : 1,
          previous_version: beforeVersion,
          version_token: contentVersion(after),
        });
      }));
    },
  },
  {
    name: "fs_edit_many",
    title: "Atomically edit multiple files",
    description:
      "Apply exact text replacements across up to 12 UTF-8 files in one call. Validates every file (path, version, exact match) before writing any file; if any edit fails validation, zero files are modified. Auto-handles LF/CRLF line endings while preserving each file's original line endings.",
    scope: "write",
    readOnly: false,
    schema: {
      workspace,
      cwd,
      edits: z.array(z.object({
        path: z.string().min(1).max(4096),
        old_text: z.string().min(1),
        new_text: z.string(),
        replace_all: z.boolean().default(false),
        if_version: z.string().min(1).max(100).optional().describe("Optional version_token from fs_read."),
      })).min(1).max(12),
    },
    async handler(args, ctx) {
      const edits = args.edits as Array<{ path: string; old_text: string; new_text: string; replace_all?: boolean; if_version?: string }>;
      // Phase 1: resolve and validate all targets without mutating disk.
      const seen = new Set<string>();
      const prepared: Array<{
        target: ReturnType<typeof resolveToolTarget>;
        leaf: string;
        beforeVersion: string;
        after: string;
        replacements: number;
      }> = [];
      for (const edit of edits) {
        const target = resolveToolTarget(ctx, { workspace: args.workspace, cwd: args.cwd, path: edit.path }, { mustExist: true });
        assertWritable(ctx, target);
        const key = process.platform === "win32" ? target.absolute.toLowerCase() : target.absolute;
        if (seen.has(key)) throw new ToolError(`duplicate path in fs_edit_many: ${target.display}`, "duplicate_path");
        seen.add(key);
        const leaf = await resolveLeafWriteTarget(target.absolute);
        await assertNoUnresolvedPublication(leaf);
        const buf = await readFile(target.absolute);
        if (buf.byteLength > 5 * 1024 * 1024) throw new ToolError(`file is ${buf.byteLength} bytes; limit is 5 MB: ${target.display}`, "file_too_large");
        if (buf.subarray(0, 8192).includes(0)) throw new ToolError(`binary file; edit not supported: ${target.display}`, "binary_file");
        const before = buf.toString("utf8");
        if (!Buffer.from(before, "utf8").equals(buf)) throw new ToolError(`file is not valid UTF-8: ${target.display}`, "invalid_encoding");
        const beforeVersion = contentVersion(buf);
        if (edit.if_version !== undefined && edit.if_version !== beforeVersion) {
          throw new ToolError(`version mismatch: ${target.display} is ${beforeVersion}; re-read before editing`, "version_mismatch");
        }
        const { after, occurrences } = applyTextEdit(before, edit.old_text, edit.new_text, Boolean(edit.replace_all), target.display);
        prepared.push({ target, leaf, beforeVersion, after, replacements: edit.replace_all ? occurrences : 1 });
      }
      // Phase 2: write all validated files atomically.
      const results = [];
      for (const item of prepared) {
        await withPathWriteLock(item.target.absolute, () => withFileMutationLock(item.target.absolute, async () => {
          await writeFileAtomic(item.leaf, item.after);
        }));
        results.push({
          path: item.target.display,
          absolute_path: item.target.absolute,
          replacements: item.replacements,
          previous_version: item.beforeVersion,
          version_token: contentVersion(item.after),
        });
      }
      return ok({ files: results, count: results.length }, `Edited ${results.length} file(s): ${results.map((r) => r.path).join(", ")}`);
    },
  },
  {
    name: "fs_mkdir",
    title: "Create directory",
    description: "Create a directory (recursively) inside a workspace, or at an absolute path in the owner profile.",
    scope: "write",
    readOnly: false,
    schema: { workspace, cwd, path: z.string() },
    async handler(args, ctx) {
      const target = resolveToolTarget(ctx, args);
      assertWritable(ctx, target);
      await mkdir(target.absolute, { recursive: true });
      return ok({ created: target.display, absolute_path: target.absolute });
    },
  },
  {
    name: "fs_move",
    title: "Move or rename",
    description:
      "Move or rename a file or directory. An existing symlink or junction is moved as the entry itself, never as its target. Moving across volumes is not supported: rename works within one volume, so copy with fs_read/fs_write and fs_delete instead.",
    scope: "write",
    readOnly: false,
    schema: {
      workspace,
      cwd,
      from: z.string(),
      to: z.string(),
      overwrite: z.boolean().default(false),
    },
    async handler(args, ctx) {
      // allowLeafLink: rename acts on the directory entry, so a leaf link whose
      // target lives outside the jail is still safe to move.
      const from = resolveToolTarget(ctx, args, { pathKey: "from", allowLeafLink: true });
      // The destination keeps the default link protections so a dangling or
      // escaping destination link is never followed for the rename.
      const to = resolveToolTarget(ctx, args, { pathKey: "to" });
      assertWritable(ctx, from);
      assertWritable(ctx, to);
      await requireEntry(from);
      if (!args.overwrite && (await entryExists(to.absolute))) throw new ToolError("destination exists", "exists");
      await mkdir(dirname(to.absolute), { recursive: true });
      try {
        await rename(from.absolute, to.absolute);
      } catch (error) {
        if ((error as { code?: unknown }).code === "EXDEV") {
          throw new ToolError(
            `cross-volume move is not supported: ${from.display} -> ${to.display}; copy with fs_read/fs_write and remove the source with fs_delete`,
            "unsupported_operation",
          );
        }
        throw error;
      }
      return ok({
        from: from.display,
        to: to.display,
        absolute_from: from.absolute,
        absolute_to: to.absolute,
      });
    },
  },
  {
    name: "fs_glob",
    title: "Find files by glob pattern",
    description:
      "Fast native file discovery using ripgrep (--files). Finds files matching a glob pattern (e.g. '*.ts', 'src/**/*.test.ts') in one call, respecting .gitignore and skipping symlinks. Much faster than recursive fs_list.",
    scope: "read",
    readOnly: true,
    schema: {
      workspace,
      cwd,
      path: z.string().default(".").describe("Directory to search."),
      pattern: z.string().min(1).max(300).describe("Glob pattern, e.g. '*.ts', '**/*.json', 'src/**/*test*'.")
      ,
      max_results: z.number().int().min(1).max(1000).default(200),
      include_hidden: z.boolean().default(false),
    },
    async handler(args, ctx) {
      const target = resolveToolTarget(ctx, args, { mustExist: true });
      const maxResults = Number(args.max_results ?? 200);
      const rgArgs = ["rg", "--files", "-g", String(args.pattern), "--no-follow"];
      if (args.include_hidden) rgArgs.push("--hidden", "-g", "!.git/**");
      rgArgs.push(target.absolute);
      const proc = Bun.spawn(rgArgs, { stdout: "pipe", stderr: "pipe" });
      const [stdout, stderr, code] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      if (code !== 0 && code !== 1) {
        throw new ToolError(`fs_glob failed (exit ${code}): ${stderr.trim().slice(0, 300)}`, "glob_failed");
      }
      const rawLines = stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      const truncated = rawLines.length > maxResults;
      const sliced = rawLines.slice(0, maxResults);
      const files = target.ownerAccess
        ? sliced
        : sliced.map((abs) => {
            const prefix = target.root.endsWith("\\") || target.root.endsWith("/") ? target.root : target.root + (process.platform === "win32" ? "\\" : "/");
            return abs.toLowerCase().startsWith(prefix.toLowerCase()) ? abs.slice(prefix.length) : abs;
          });
      const header = `${target.display} — ${files.length}${truncated ? "+" : ""} matches for ${String(args.pattern)}`;
      const text = files.length === 0 ? `${header}\n(no matches)` : `${header}\n${files.join("\n")}`;
      return ok({ files, count: files.length, truncated, base: target.display, absolute_base: target.absolute }, text);
    },
  },
  {
    name: "fs_delete",
    title: "Delete path",
    description:
      "Delete a file or directory. Requires confirm=true. Recursive deletion requires recursive=true. A symlink or junction is removed as the entry itself; its target is never followed.",
    scope: "write",
    readOnly: false,
    destructive: true,
    schema: {
      workspace,
      cwd,
      path: z.string().min(1),
      recursive: z.boolean().default(false),
      confirm: z.boolean().describe("Must be true; guards against accidental deletion."),
    },
    async handler(args, ctx) {
      const target = resolveToolTarget(ctx, args, { allowLeafLink: true });
      assertWritable(ctx, target);
      if (args.confirm !== true) throw new ToolError("confirm must be true", "confirmation_required");
      if (samePath(target.absolute, target.root) || isFilesystemRoot(target.absolute)) {
        throw new ToolError(
          `refusing to delete the resolution base or a filesystem root: ${target.display}`,
          "invalid_arguments",
        );
      }
      const info = await requireEntry(target);
      if (info.isSymbolicLink()) {
        // Removing the reparse point itself keeps the target untouched.
        await unlink(target.absolute);
        return ok({
          deleted: target.display,
          absolute_path: target.absolute,
          recursive: Boolean(args.recursive),
          link: true,
        });
      }
      try {
        await rm(target.absolute, { recursive: Boolean(args.recursive), force: false });
      } catch (error) {
        const code = (error as { code?: unknown }).code;
        if (code === "ENOTEMPTY" || code === "EEXIST") {
          throw new ToolError(`directory is not empty: ${target.display} (use recursive=true)`, "not_empty");
        }
        throw error;
      }
      return ok({
        deleted: target.display,
        absolute_path: target.absolute,
        recursive: Boolean(args.recursive),
        link: false,
      });
    },
  },
  {
    name: "grep",
    title: "Search file contents",
    description:
      "Search with ripgrep. Returns file:line: text, capped at 200 matches. Owner profile accepts absolute paths and reports absolute paths in the output.",
    scope: "read",
    readOnly: true,
    schema: {
      workspace,
      cwd,
      pattern: z.string().min(1).describe("Regular expression (ripgrep syntax)."),
      path: z.string().default(".").describe("Subdirectory or file to search."),
      glob: z.string().optional().describe("Glob filter, e.g. '*.ts'."),
      max_results: z.number().int().min(1).max(500).default(200),
    },
    async handler(args, ctx) {
      return grepMatches(args, ctx);
    },
  },
];

function applyTextEdit(
  before: string,
  rawNeedle: string,
  rawReplacement: string,
  replaceAll: boolean,
  label?: string,
): { after: string; occurrences: number } {
  let needle = rawNeedle;
  let replacement = rawReplacement;
  let parts = before.split(needle);
  // On Windows CRLF files, allow LF-normalized needles while preserving CRLF on write.
  if (parts.length === 1 && before.includes("\r\n") && !rawNeedle.includes("\r\n") && rawNeedle.includes("\n")) {
    needle = rawNeedle.replaceAll("\n", "\r\n");
    replacement = rawReplacement.includes("\r\n") ? rawReplacement : rawReplacement.replaceAll("\n", "\r\n");
    parts = before.split(needle);
  }
  const occurrences = parts.length - 1;
  const suffix = label ? ` (${label})` : "";
  if (occurrences === 0) throw new ToolError(`old_text not found${suffix}`, "not_found");
  if (occurrences > 1 && !replaceAll) {
    throw new ToolError(`old_text occurs ${occurrences} times${suffix}; add surrounding context or set replace_all`, "ambiguous");
  }
  return { after: parts.join(replacement), occurrences };
}
