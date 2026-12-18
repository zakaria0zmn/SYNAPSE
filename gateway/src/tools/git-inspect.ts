import { dirname, isAbsolute } from "node:path";
import { stat } from "node:fs/promises";
import { z } from "zod";
import { ok, resolveToolTarget, ToolError, type ToolContext, type ToolDef } from "./types.ts";

const MAX_OUTPUT = 64 * 1024;
const TIMEOUT_MS = 3000;
const location = {
  workspace: z.string().optional(),
  path: z.string().min(1).max(4096).default(".").describe("A directory inside a local Windows Git worktree."),
};

function gitBinary() {
  // Search from the trusted runtime directory, never from a caller's checkout.
  const found = Bun.which(process.platform === "win32" ? "git.exe" : "git", { cwd: dirname(process.execPath) });
  if (!found || !isAbsolute(found)) throw new ToolError("Git is not available on this PC.", "git_unavailable");
  return found;
}

async function runGit(cwd: string, subcommand: readonly string[], opts: { timeoutMs?: number; maxOutput?: number; signal?: AbortSignal } = {}) {
  opts.signal?.throwIfAborted();
  const maxOutput = opts.maxOutput ?? MAX_OUTPUT;
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key))),
    GIT_OPTIONAL_LOCKS: "0",
    GIT_TERMINAL_PROMPT: "0",
    GIT_NO_LAZY_FETCH: "1",
    GIT_ALLOW_PROTOCOL: "",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
    LC_ALL: "C",
  };
  const child = Bun.spawn([
    gitBinary(), "--no-pager", "--no-optional-locks", "--no-replace-objects",
    "-c", "core.fsmonitor=false", "-c", "submodule.recurse=false", "-c", "core.quotepath=false", ...subcommand,
  ], { cwd, env, stdin: "ignore", stdout: "pipe", stderr: "ignore", windowsHide: true });
  let timedOut = false;
  let tooLarge = false;
  const kill = () => { try { child.kill(); } catch { /* Process already exited. */ } };
  const onAbort = () => { timedOut = true; kill(); };
  opts.signal?.addEventListener("abort", onAbort, { once: true });
  if (opts.signal?.aborted) onAbort();
  const timer = setTimeout(onAbort, opts.timeoutMs ?? TIMEOUT_MS);
  const reader = child.stdout.getReader();
  const chunks: Buffer[] = [];
  let bytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxOutput) { tooLarge = true; kill(); break; }
      chunks.push(Buffer.from(value));
    }
    const code = await child.exited;
    if (timedOut) throw new ToolError("The Git inspection timed out.", "git_timeout");
    if (tooLarge) throw new ToolError("The Git inspection output exceeds the limit.", "git_output_limit");
    return { code, output: Buffer.concat(chunks).toString("utf8") };
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener("abort", onAbort);
    reader.releaseLock();
    if (child.exitCode === null) kill();
    await child.exited;
  }
}

export async function repository(args: Record<string, unknown>, ctx: ToolContext, signal?: AbortSignal) {
  signal?.throwIfAborted();
  // Git worktrees (including .git indirections and object stores) can reach
  // outside a workspace root. Only register these tools in the owner profile.
  if (ctx.config.accessProfile !== "owner") throw new ToolError("Git inspection requires the owner profile.", "forbidden");
  const target = resolveToolTarget(ctx, args, { mustExist: true });
  if (!(await stat(target.absolute)).isDirectory()) throw new ToolError("Select a Git directory.", "invalid_arguments");
  const root = await runGit(target.absolute, ["rev-parse", "--show-toplevel"], { signal });
  if (root.code !== 0 || !root.output.trimEnd()) {
    throw new ToolError("No accessible Git worktree was found.", "git_repository_not_found");
  }
  return { cwd: target.absolute, root: root.output.trimEnd() };
}

function parseBranchLine(line: string) {
  let body = line.replace(/^## /, "");
  let staged = 0;
  let unstaged = 0;
  let untracked = 0;
  const counts = /\[(.+)\]$/.exec(body);
  if (counts) body = body.slice(0, counts.index).trimEnd();
  const aheadBehind = counts ? /ahead (\d+)/.exec(counts[1]!) : null;
  const behindMatch = counts ? /behind (\d+)/.exec(counts[1]!) : null;
  if (body.startsWith("No commits yet on ")) {
    return { branch: body.slice("No commits yet on ".length), head_state: "unborn" as const,
      upstream: null, ahead: 0, behind: 0, staged, unstaged, untracked };
  }
  if (body === "HEAD (no branch)" || body.startsWith("HEAD (no branch)")) {
    return { branch: null, head_state: "detached" as const, upstream: null,
      ahead: aheadBehind ? Number(aheadBehind[1]) : 0, behind: behindMatch ? Number(behindMatch[1]) : 0,
      staged, unstaged, untracked };
  }
  const dots = body.indexOf("...");
  const branch = dots === -1 ? body : body.slice(0, dots);
  const upstream = dots === -1 ? null : body.slice(dots + 3);
  return { branch, head_state: "branch" as const, upstream, ahead: aheadBehind ? Number(aheadBehind[1]) : 0,
    behind: behindMatch ? Number(behindMatch[1]) : 0, staged, unstaged, untracked };
}

/** Porcelain v1 status with branch header; bounded by `limit` entries. */
export async function gitStatusAt(cwd: string, limit: number, signal?: AbortSignal) {
  const res = await runGit(cwd, [
    "status", "--porcelain=v1", "-z", "--branch", "--untracked-files=normal",
    "--ignore-submodules=all", "--no-renames", "--",
  ], { signal });
  if (res.code !== 0) throw new ToolError("Could not inspect Git status.", "git_inspection_failed");
  const records = res.output.split("\0").filter(Boolean);
  let branch: ReturnType<typeof parseBranchLine> | null = null;
  let staged = 0;
  let unstaged = 0;
  let untracked = 0;
  const entries: Array<{ path: string; index: string; worktree: string; untracked: boolean }> = [];
  let total = 0;
  const conflicts: Array<{ path: string; index: string; worktree: string }> = [];
  const conflictCodes = new Set(["DD", "AU", "UD", "UA", "DU", "AA", "UU"]);
  for (const record of records) {
    if (record.startsWith("## ")) { branch = parseBranchLine(record); continue; }
    if (record.length < 4) continue;
    const x = record[0]!;
    const y = record[1]!;
    const path = record.slice(3);
    const isUntracked = x === "?" && y === "?";
    total++;
    if (conflictCodes.has(`${x}${y}`)) conflicts.push({ path, index: x, worktree: y });
    if (isUntracked) untracked++;
    else {
      if (x !== " " && x !== "?") staged++;
      if (y !== " " && y !== "?") unstaged++;
    }
    if (entries.length < limit) entries.push({ path, index: x, worktree: y, untracked: isUntracked });
  }
  return {
    ...(branch ?? { branch: null, head_state: "unknown", upstream: null, ahead: 0, behind: 0,
      staged: 0, unstaged: 0, untracked: 0 }),
    staged, unstaged, untracked,
    clean: staged === 0 && unstaged === 0 && untracked === 0 && conflicts.length === 0,
    entries, conflicts: conflicts.slice(0, limit), has_more: total > entries.length,
  };
}

export async function gitLogAt(cwd: string, limit: number, signal?: AbortSignal) {
  const head = await runGit(cwd, ["rev-parse", "--verify", "--quiet", "HEAD"], { signal });
  if (head.code !== 0) return { head_state: "unborn" as const, commits: [], has_more: false };
  const res = await runGit(cwd, [
    "log", `-n`, String(limit + 1), "--format=%H%x1f%h%x1f%an%x1f%at%x1f%s%x1e",
    "--no-decorate", "--no-show-signature", "--no-color", "--no-notes",
  ], { signal });
  if (res.code !== 0) throw new ToolError("Could not read Git history.", "git_inspection_failed");
  const rows = res.output.split("\x1e").map((row) => row.trim()).filter(Boolean);
  const commits = rows.slice(0, limit).map((row) => {
    const [hash, short, author, epoch, subject] = row.split("\x1f");
    return {
      hash: hash ?? "", short: short ?? "", author: author ?? "",
      date: epoch && /^\d+$/.test(epoch) ? new Date(Number(epoch) * 1000).toISOString() : null,
      subject: subject ?? "",
    };
  });
  return { head_state: "commits" as const, commits, has_more: rows.length > limit };
}

function assertRevision(value: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9._/@{}~^:-]{0,199}$/.test(value)) {
    throw new ToolError("Invalid Git revision expression.", "invalid_arguments");
  }
  return value;
}

export async function gitDiffAt(cwd: string, args: {
  from?: string; to?: string; staged?: boolean; file?: string; files_only?: boolean; limit?: number;
}, signal?: AbortSignal) {
  const from = args.from ? assertRevision(args.from) : null;
  const to = args.to ? assertRevision(args.to) : null;
  if (to && !from) throw new ToolError("to requires from", "invalid_arguments");
  const limit = Math.max(1, Math.min(100, Math.floor(args.limit ?? 30)));
  const paths = args.file ? ["--", args.file] : [];
  if (args.files_only) {
    const cmd = ["diff"];
    if (args.staged && !from) cmd.push("--cached");
    if (from) cmd.push(from, to ?? "HEAD");
    cmd.push("--numstat", "-z", "--no-ext-diff", "--no-textconv", "--no-renames", "--ignore-submodules=all", ...paths);
    const res = await runGit(cwd, cmd, { signal });
    if (res.code !== 0) throw new ToolError("Could not inspect Git changes.", "git_inspection_failed");
    const files = res.output.split("\0").filter(Boolean).map(row => {
      const match = /^(\d+|-)\t(\d+|-)\t([\s\S]+)$/.exec(row);
      if (!match) throw new ToolError("Git returned an unexpected change summary.", "git_inspection_failed");
      return { path: match[3], added: match[1] === "-" ? null : Number(match[1]), deleted: match[2] === "-" ? null : Number(match[2]) };
    });
    return {
      mode: "stat" as const, from, to: from ? (to ?? "HEAD") : args.staged ? "index" : "worktree",
      files: files.slice(0, limit), total_files: files.length, has_more: files.length > limit,
    };
  }
  const cmd = ["diff", "--no-color", "--no-ext-diff", "--no-textconv", "--unified=3", "--src-prefix=a/", "--dst-prefix=b/"];
  if (args.staged && !from) cmd.push("--cached");
  if (from) cmd.push(from, to ?? "HEAD");
  cmd.push("--", ...(args.file ? [args.file] : []));
  const res = await runGit(cwd, cmd, { signal, maxOutput: 256 * 1024 });
  if (res.code !== 0) throw new ToolError("Could not inspect Git diff.", "git_inspection_failed");
  const files: Array<{ path: string; added: number; deleted: number; binary: boolean }> = [];
  for (const block of res.output.split(/^diff --git /m).slice(1)) {
    const path = /^\+\+\+ b\/(.+)$/m.exec(block)?.[1] ?? /^--- a\/(.+)$/m.exec(block)?.[1] ?? "(unknown)";
    let added = 0;
    let deleted = 0;
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith("+") && !line.startsWith("+++")) added++;
      else if (line.startsWith("-") && !line.startsWith("---")) deleted++;
    }
    files.push({ path, added, deleted, binary: /^Binary files /m.test(block) });
  }
  const patch = res.output.slice(0, 96 * 1024);
  return {
    mode: "patch" as const, from, to: from ? (to ?? "HEAD") : args.staged ? "index" : "worktree",
    files, total_files: files.length, patch, truncated: res.output.length > patch.length,
    bytes: Buffer.byteLength(res.output),
  };
}

export async function gitWorktreesAt(cwd: string, signal?: AbortSignal) {
  const res = await runGit(cwd, ["worktree", "list", "--porcelain"], { signal });
  if (res.code !== 0) throw new ToolError("Could not inspect Git worktrees.", "git_inspection_failed");
  const entries: Array<Record<string, unknown>> = [];
  let current: Record<string, unknown> | null = null;
  for (const line of res.output.split(/\r?\n/)) {
    if (!line) {
      if (current) entries.push(current);
      current = null;
      continue;
    }
    const space = line.indexOf(" ");
    const key = space === -1 ? line : line.slice(0, space);
    const value = space === -1 ? true : line.slice(space + 1);
    if (key === "worktree") {
      if (current) entries.push(current);
      current = { path: value };
    } else if (current) {
      if (key === "HEAD") current.head = value;
      else if (key === "branch") current.branch = String(value).replace(/^refs\/heads\//, "");
      else if (key === "detached" || key === "bare" || key === "locked" || key === "prunable") current[key] = true;
    }
  }
  if (current) entries.push(current);
  return { worktrees: entries, total: entries.length };
}

export async function gitTopLevelAt(cwd: string, signal?: AbortSignal) {
  const res = await runGit(cwd, ["rev-parse", "--show-toplevel"], { signal });
  if (res.code !== 0 || !res.output.trimEnd()) {
    throw new ToolError("No accessible Git worktree was found.", "git_repository_not_found");
  }
  return res.output.trimEnd();
}

export async function gitRepoAt(cwd: string, signal?: AbortSignal) {
  // Sequential calls avoid leaving a sibling child running if one fails.
  const branch = await runGit(cwd, ["symbolic-ref", "--quiet", "--short", "HEAD"], { signal });
  const head = await runGit(cwd, ["rev-parse", "--verify", "--quiet", "HEAD"], { signal });
  const commit = head.code === 0 ? head.output.trim() : null;
  if ((head.code !== 0 && head.code !== 1) || (branch.code !== 0 && branch.code !== 1) ||
      (commit !== null && !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(commit))) {
    throw new ToolError("Could not inspect Git HEAD.", "git_inspection_failed");
  }
  return {
    branch: branch.code === 0 ? branch.output.trimEnd() : null,
    head: commit,
    head_state: commit === null ? "unborn" : branch.code === 1 ? "detached" : "branch",
  };
}

function statusText(status: Awaited<ReturnType<typeof gitStatusAt>>) {
  const lines = status.entries.map((e) => `${e.index}${e.worktree} ${e.path}`);
  const header = `## ${status.branch ?? "HEAD"}${status.upstream ? `...${status.upstream}` : ""}` +
    `${status.ahead ? ` [ahead ${status.ahead}]` : ""}${status.behind ? ` [behind ${status.behind}]` : ""}`;
  return [header, ...lines, ...(status.has_more ? ["... more changes"] : [])].join("\n");
}

const limitSchema = z.number().int().min(1).max(100).default(30);

export const gitTools: ToolDef[] = [
  {
    name: "git_repo_info",
    title: "Inspect Git repository identity",
    scope: "read", readOnly: true,
    description: "Read the local Git worktree root, branch and HEAD commit without shell execution or worktree checks. This does not tell you if the worktree is clean.",
    schema: location,
    async handler(args, ctx) {
      const repo = await repository(args, ctx);
      return ok({ root: repo.root, ...(await gitRepoAt(repo.cwd)), worktree_checked: false });
    },
  },
  {
    name: "git_status",
    title: "Read Git working tree status",
    scope: "read", readOnly: true,
    description: "Read branch, ahead/behind, and changed, staged and untracked paths without shell execution. Returns bounded entries plus exact counts; use a larger limit only when the listing was truncated.",
    schema: { ...location, limit: limitSchema },
    async handler(args, ctx) {
      const repo = await repository(args, ctx);
      const status = await gitStatusAt(repo.cwd, Number(args.limit));
      return {
        text: statusText(status),
        structured: { root: repo.root, ...status },
      };
    },
  },
  {
    name: "git_log",
    title: "Read recent Git history",
    scope: "read", readOnly: true,
    description: "List recent commits (hash, author, date, subject) without shell execution or pager output. Does not fetch.",
    schema: { ...location, limit: limitSchema },
    async handler(args, ctx) {
      const repo = await repository(args, ctx);
      const log = await gitLogAt(repo.cwd, Number(args.limit));
      const text = log.commits.map((c) => `${c.short} ${c.date?.slice(0, 10) ?? ""} ${c.author}: ${c.subject}`).join("\n");
      return { text: text || "(no commits)", structured: { root: repo.root, ...log } };
    },
  },
  {
    name: "git_diff",
    title: "Read Git changes or a bounded diff",
    description: "Inspect working-tree, staged, or revision-to-revision changes without shell execution. Returns a bounded patch or per-file line statistics; large diffs should be narrowed with file or files_only. Does not mutate the repository.",
    scope: "read", readOnly: true,
    schema: {
      ...location,
      from: z.string().min(1).max(200).optional().describe("Optional base revision; enables revision-to-revision inspection."),
      to: z.string().min(1).max(200).optional().describe("Optional target revision; requires from and defaults to HEAD."),
      staged: z.boolean().default(false).describe("Inspect the index instead of the working tree when from is omitted."),
      file: z.string().min(1).max(4096).optional().describe("Optional path filter inside the worktree."),
      files_only: z.boolean().default(false).describe("Return only per-file added/deleted counts."),
      limit: z.number().int().min(1).max(100).default(30),
    },
    async handler(args, ctx) {
      const repo = await repository(args, ctx);
      const diff = await gitDiffAt(repo.cwd, {
        from: args.from as string | undefined, to: args.to as string | undefined,
        staged: args.staged === true, file: args.file as string | undefined,
        files_only: args.files_only === true, limit: Number(args.limit),
      });
      if (diff.mode === "stat") {
        const text = diff.files.map((file) => `${file.added ?? "-"}\t${file.deleted ?? "-"}\t${file.path}`).join("\n") || "(no changes)";
        return ok({ root: repo.root, ...diff }, text);
      }
      const summary = diff.files.map((file) => `${file.added}+ ${file.deleted}- ${file.path}`).join("\n") || "(no changes)";
      return {
        text: `${summary}\n${diff.truncated ? "[patch preview truncated; use file or files_only]\n" : ""}${diff.patch.slice(0, 12_000)}`.slice(0, 14_000),
        structured: { root: repo.root, ...diff },
      };
    },
  },
  {
    name: "git_worktrees",
    title: "List Git worktrees",
    scope: "read", readOnly: true,
    description: "List local Git worktrees and their checked-out branches or detached HEADs. Read-only; does not create, prune or modify worktrees.",
    schema: { ...location },
    async handler(args, ctx) {
      const repo = await repository(args, ctx);
      const worktrees = await gitWorktreesAt(repo.cwd);
      return {
        text: worktrees.worktrees.map((entry) => `${entry.path} ${entry.branch ?? (entry.detached ? "(detached)" : "")} ${String(entry.head ?? "").slice(0, 12)}`).join("\n"),
        structured: { root: repo.root, ...worktrees },
      };
    },
  },
  {
    name: "git_staged_summary",
    title: "Summarize staged Git changes",
    scope: "read", readOnly: true,
    description: "List staged changes and line counts from the local Git index. Does not read working-tree diffs, run external diff or text conversion, or include submodules. A zero count does not mean the worktree is clean.",
    schema: { ...location, limit: limitSchema },
    async handler(args, ctx) {
      const repo = await repository(args, ctx);
      const diff = await runGit(repo.cwd, [
        "diff", "--cached", "--numstat", "-z", "--no-ext-diff", "--no-textconv",
        "--no-renames", "--ignore-submodules=all", "--",
      ]);
      if (diff.code !== 0) throw new ToolError("Could not inspect staged Git changes.", "git_inspection_failed");
      const files = diff.output.split("\0").filter(Boolean).map(row => {
        const match = /^(\d+|-)\t(\d+|-)\t([\s\S]+)$/.exec(row);
        if (!match) throw new ToolError("Git returned an unexpected staged summary.", "git_inspection_failed");
        return { path: match[3], added: match[1] === "-" ? null : Number(match[1]),
          deleted: match[2] === "-" ? null : Number(match[2]) };
      });
      const limit = Number(args.limit);
      return ok({
        root: repo.root, staged_files: files.length, files: files.slice(0, limit),
        has_more: files.length > limit, worktree_checked: false, submodules_included: false,
      });
    },
  },
];
