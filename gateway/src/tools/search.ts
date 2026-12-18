import type { Database } from "bun:sqlite";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { stat } from "node:fs/promises";
import { z } from "zod";
import { ok, resolveToolTarget, ToolError, type ResolvedToolTarget, type ToolContext, type ToolDef } from "./types.ts";

type SearchStatus = "running" | "succeeded" | "failed" | "cancelled" | "timed_out" | "limit_reached";
interface Hit { path: string; line?: number; text?: string; text_truncated?: boolean }
interface SearchChild {
  stdout: ReadableStream<Uint8Array>;
  stderr: ReadableStream<Uint8Array>;
  exited: Promise<number>;
  kill(): void;
}
interface Search {
  id: string;
  owner: string;
  label?: string;
  startedAt: number;
  mode: "files" | "content";
  status: SearchStatus;
  hits: Hit[];
  bytes: number;
  skipped: number;
  child?: SearchChild;
  expiresAt: number;
  error?: string;
}

const maxRetained = 24;
const maxActive = 4;
const retentionMs = 15 * 60_000;
const maxRowChars = 65_536;
const maxResultBytes = 1_048_576;

async function lines(stream: ReadableStream<Uint8Array>, onLine: (line: string) => void, onLong: () => void) {
  const decoder = new TextDecoder();
  const reader = stream.getReader();
  let pending = "";
  let discarding = false;
  const consume = (text: string) => {
    for (let at = 0; at < text.length;) {
      const end = text.indexOf("\n", at);
      const stop = end < 0 ? text.length : end;
      if (!discarding) {
        if (pending.length + stop - at > maxRowChars) {
          onLong();
          pending = "";
          discarding = true;
        } else pending += text.slice(at, stop);
      }
      if (end < 0) break;
      if (!discarding) onLine(pending.replace(/\r$/, ""));
      discarding = false;
      pending = "";
      at = end + 1;
    }
  };
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      consume(decoder.decode(next.value, { stream: true }));
    }
    consume(decoder.decode());
    if (!discarding && pending) onLine(pending);
  } finally {
    reader.releaseLock();
  }
}

class Searches {
  private readonly sessions = new Map<string, Search>();
  private stopped = false;

  private prune() {
    const now = Date.now();
    for (const [id, search] of this.sessions) {
      if (!search.child && search.expiresAt <= now) this.sessions.delete(id);
    }
  }

  get(owner: string, id: string): Search {
    this.prune();
    const session = this.sessions.get(id);
    if (!session || session.owner !== owner) throw new ToolError("Search session is unknown or expired", "unknown_search");
    return session;
  }

  list(owner: string, filters: { label?: string; runningOnly: boolean; limit: number }) {
    this.prune();
    return [...this.sessions.values()].reverse()
      .filter(s => s.owner === owner
        && (!filters.runningOnly || s.status === "running")
        && (filters.label === undefined || s.label === filters.label))
      .slice(0, filters.limit);
  }

  stop(session: Search, status: "cancelled" | "timed_out" | "limit_reached") {
    if (session.status !== "running") return;
    session.status = status;
    try { session.child?.kill(); } catch { /* already exiting */ }
  }

  shutdown() {
    this.stopped = true;
    for (const session of this.sessions.values()) this.stop(session, "cancelled");
    this.sessions.clear();
  }

  async start(owner: string, target: ResolvedToolTarget, options: {
    mode: "files" | "content"; pattern: string; regex: boolean; glob?: string; maxResults: number; timeoutMs: number; label?: string;
  }): Promise<Search> {
    const info = await stat(target.absolute);
    if (this.stopped) throw new ToolError("Search service is stopping", "search_unavailable");
    if ((!info.isDirectory() && !info.isFile()) || (options.mode === "files" && !info.isDirectory())) {
      throw new ToolError("Select a directory, or a regular file for a content search", "invalid_arguments");
    }
    this.prune();
    if ([...this.sessions.values()].filter(s => s.child).length >= maxActive) {
      throw new ToolError("Too many searches are active", "search_busy");
    }
    while (this.sessions.size >= maxRetained) {
      const expired = [...this.sessions].find(([, s]) => !s.child);
      if (!expired) throw new ToolError("Too many searches are active", "search_busy");
      this.sessions.delete(expired[0]);
    }
    const parent = info.isDirectory() ? target.absolute : dirname(target.absolute);
    const cmd = ["rg", "--no-config", "--no-follow", "--color", "never"];
    if (options.glob) cmd.push("--glob=" + options.glob);
    if (options.mode === "files") cmd.push("--files", "--null", "--", ".");
    else {
      cmd.push("--json", "--line-number");
      if (!options.regex) cmd.push("--fixed-strings");
      cmd.push("--regexp=" + options.pattern, "--", info.isDirectory() ? "." : target.absolute);
    }
    let child: SearchChild;
    try {
      child = Bun.spawn({ cmd, cwd: parent, stdin: "ignore", stdout: "pipe", stderr: "pipe", windowsHide: true });
    } catch {
      throw new ToolError("Could not start ripgrep on this computer", "rg_unavailable");
    }

    const session: Search = {
      id: crypto.randomUUID(), owner, label: options.label, startedAt: Date.now(), mode: options.mode, status: "running",
      hits: [], bytes: 0, skipped: 0, child, expiresAt: Infinity,
    };
    this.sessions.set(session.id, session);
    const nameFilter = options.pattern.toLowerCase();
    const add = (raw: string, details: Omit<Hit, "path"> = {}) => {
      if (session.status !== "running") return;
      const absolute = resolve(parent, raw);
      const childPath = relative(target.root, absolute);
      if (!target.ownerAccess && (childPath === ".." || childPath.startsWith(".." + (process.platform === "win32" ? "\\" : "/")) || isAbsolute(childPath))) {
        session.skipped++;
        return;
      }
      const hit: Hit = { path: target.ownerAccess ? absolute : childPath || ".", ...details };
      const bytes = Buffer.byteLength(JSON.stringify(hit), "utf8");
      if (session.hits.length >= options.maxResults || session.bytes + bytes > maxResultBytes) {
        this.stop(session, "limit_reached");
        return;
      }
      session.bytes += bytes;
      session.hits.push(hit);
    };

    let stderr = "";
    const timeout = setTimeout(() => this.stop(session, "timed_out"), options.timeoutMs);
    void (async () => {
      try {
        const stdout = options.mode === "files"
          ? this.readNames(child.stdout, file => {
              if (file.toLowerCase().includes(nameFilter)) add(file);
            }, () => { session.skipped++; })
          : lines(child.stdout, line => {
              let event;
              try { event = JSON.parse(line); } catch { session.skipped++; return; }
              if (event?.type !== "match") return;
              const raw = event.data?.path?.text;
              const text = event.data?.lines?.text;
              const number = event.data?.line_number;
              if (typeof raw !== "string" || typeof text !== "string" || typeof number !== "number") { session.skipped++; return; }
              const excerpt = text.replace(/\r?\n$/, "");
              add(raw, { line: number, text: excerpt.slice(0, 500).replace(/[\uD800-\uDBFF]$/, ""), ...(excerpt.length > 500 ? { text_truncated: true } : {}) });
            }, () => { session.skipped++; });
        const err = lines(child.stderr, line => { if (!stderr) stderr = line.slice(0, 300); }, () => {});
        const [code] = await Promise.all([child.exited, stdout, err]);
        if (session.status === "running") {
          session.status = code === 0 || code === 1 ? "succeeded" : "failed";
          if (session.status === "failed") session.error = stderr || "ripgrep exited with an error";
        }
      } catch {
        if (session.status === "running") {
          session.status = "failed";
          session.error = "Could not read the search result stream";
        }
        try { child.kill(); } catch { /* already exiting */ }
        await child.exited.catch(() => {});
      } finally {
        clearTimeout(timeout);
        session.child = undefined;
        session.expiresAt = Date.now() + retentionMs;
      }
    })();
    return session;
  }

  private async readNames(stream: ReadableStream<Uint8Array>, onName: (file: string) => void, onLong: () => void) {
    const decoder = new TextDecoder("utf-8", { fatal: false });
    const reader = stream.getReader();
    let pending = "";
    let dropping = false;
    try {
      for (;;) {
        const next = await reader.read();
        if (next.done) break;
        const parts = decoder.decode(next.value, { stream: true }).split("\0");
        for (let i = 0; i < parts.length; i++) {
          if (!dropping) {
            if (pending.length + parts[i]!.length > 4096) { dropping = true; pending = ""; onLong(); }
            else pending += parts[i]!;
          }
          if (i !== parts.length - 1) {
            if (!dropping && pending) onName(pending);
            dropping = false;
            pending = "";
          }
        }
      }
      // rg --null terminates every filename; never accept an incomplete tail.
    } finally { reader.releaseLock(); }
  }
}

const registries = new WeakMap<Database, Searches>();
function registry(ctx: ToolContext) {
  let value = registries.get(ctx.db);
  if (!value) { value = new Searches(); registries.set(ctx.db, value); }
  return value;
}
export function shutdownSearches(db: Database) {
  const manager = registries.get(db) ?? new Searches();
  registries.set(db, manager);
  manager.shutdown();
}
function summary(s: Search) {
  return { search_id: s.id, mode: s.mode, status: s.status, available: s.hits.length, skipped: s.skipped, error: s.error ?? null };
}
const id = z.string().uuid();
const recoveryLabel = z.string().trim().min(1).max(80).regex(/^[^\u0000-\u001f\u007f]+$/u)
  .describe("Optional short recovery label, not a path, search pattern, or secret.");
export const searchTools: ToolDef[] = [
  {
    name: "search_start",
    title: "Start a paged file search",
    scope: "read", readOnly: true,
    description: "Start a bounded background search for filename/path substrings or file contents. Poll search_next by cursor or use search_list to recover a lost ID. Standard ripgrep ignore rules apply; symbolic links are not followed while traversing.",
    schema: {
      workspace: z.string().optional(), cwd: z.string().optional(), path: z.string().max(4096).default("."),
      mode: z.enum(["files", "content"]).default("content"),
      pattern: z.string().min(1).max(512).describe("Literal pattern by default; file-name mode uses a case-insensitive path substring."),
      regex: z.boolean().default(false).describe("Use ripgrep regex syntax for content mode only."),
      glob: z.string().min(1).max(160).optional(),
      label: recoveryLabel.optional(),
      max_results: z.number().int().min(1).max(4000).default(1000),
      timeout_ms: z.number().int().min(500).max(30_000).default(12_000),
    },
    async handler(args, ctx) {
      const mode = args.mode as "files" | "content";
      const pattern = String(args.pattern);
      const glob = typeof args.glob === "string" ? args.glob : undefined;
      if (pattern.includes("\0") || glob?.includes("\0") || (mode === "files" && args.regex)) {
        throw new ToolError("Invalid search pattern", "invalid_arguments");
      }
      const target = resolveToolTarget(ctx, args, { mustExist: true });
      const session = await registry(ctx).start(ctx.principal.sub, target, {
        mode, pattern, glob, label: args.label as string | undefined, regex: Boolean(args.regex),
        maxResults: Number(args.max_results), timeoutMs: Number(args.timeout_ms),
      });
      return ok({ ...summary(session), label: session.label ?? null, next_cursor: 0 });
    },
  },
  {
    name: "search_list",
    title: "Recover recent file search IDs",
    scope: "read", readOnly: true,
    description: "List recent search sessions owned by this connection, newest first, with optional exact label or running-only filtering. Use search_next with a recovered ID. No search is started or restarted.",
    schema: {
      label: recoveryLabel.optional(),
      running_only: z.boolean().default(false),
      limit: z.number().int().min(1).max(maxRetained).default(8),
    },
    async handler(args, ctx) {
      const sessions = registry(ctx).list(ctx.principal.sub, {
        label: args.label as string | undefined,
        runningOnly: Boolean(args.running_only),
        limit: Number(args.limit),
      });
      return ok({ searches: sessions.map(s => ({
        search_id: s.id, label: s.label ?? null, mode: s.mode, status: s.status,
        available: s.hits.length, skipped: s.skipped,
        started_at: new Date(s.startedAt).toISOString(),
        expires_at: Number.isFinite(s.expiresAt) ? new Date(s.expiresAt).toISOString() : null,
      })) });
    },
  },
  {
    name: "search_next",
    title: "Read the next page of search results",
    scope: "read", readOnly: true,
    description: "Read from a search cursor. Reuse a cursor to retry the same page. Results already returned never move, and new results may arrive at the end while search is running.",
    schema: {
      search_id: id, cursor: z.number().int().min(0).default(0),
      limit: z.number().int().min(1).max(50).default(25),
      wait_ms: z.number().int().min(0).max(3000).default(0),
    },
    async handler(args, ctx) {
      const s = registry(ctx).get(ctx.principal.sub, String(args.search_id));
      const cursor = Number(args.cursor);
      if (cursor > s.hits.length) throw new ToolError("Cursor is beyond the current search results", "invalid_cursor");
      const until = Date.now() + Number(args.wait_ms);
      while (s.status === "running" && s.hits.length === cursor && Date.now() < until) await Bun.sleep(40);
      const hits = s.hits.slice(cursor, cursor + Number(args.limit));
      const next_cursor = cursor + hits.length;
      return ok({ ...summary(s), hits, next_cursor, has_more: next_cursor < s.hits.length || s.status === "running" });
    },
  },
  {
    name: "search_cancel",
    title: "Stop a running file search",
    scope: "read", readOnly: false, destructive: false,
    description: "Stop one active search owned by this connection. Already collected results can still be paged.",
    schema: { search_id: id },
    async handler(args, ctx) {
      const manager = registry(ctx);
      const s = manager.get(ctx.principal.sub, String(args.search_id));
      manager.stop(s, "cancelled");
      return ok(summary(s));
    },
  },
];
