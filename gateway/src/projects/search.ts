import { lstat, open, realpath } from "node:fs/promises";
import { relative, resolve } from "node:path";
import { contentVersion } from "../tools/core.ts";
import type { ToolContext } from "../tools/types.ts";
import { ToolError } from "../tools/types.ts";
import { excludedFromIndex, withinRoot } from "./detect.ts";
import {
  getProject,
  listProjects,
  projectAuthorized,
  requireAuthorizedProject,
  type ProjectRecord,
} from "./registry.ts";

function ftsQuery(input: string): string {
  const tokens = input.match(/[A-Za-z0-9_$\u0080-\uFFFF]+/g) ?? [];
  if (tokens.length === 0) throw new ToolError("search query needs at least one word character", "invalid_arguments");
  return tokens.slice(0, 12).map((token) => `"${token.replace(/"/g, '""')}"*`).join(" AND ");
}

function projectIds(ctx: ToolContext, requested: unknown): ProjectRecord[] {
  if (typeof requested === "string" && requested.length > 0) {
    return [requireAuthorizedProject(ctx, requested)];
  }
  return listProjects(ctx.db, 500).filter((project) => projectAuthorized(ctx, project) && project.snapshot);
}

function assertCurrentPolicy(ctx: ToolContext, project: ProjectRecord): void {
  const current = requireAuthorizedProject(ctx, project.id);
  if (current.updatedAt !== project.updatedAt || JSON.stringify(current.snapshot?.exclusions) !== JSON.stringify(project.snapshot?.exclusions))
    throw new ToolError("Project policy or index changed during retrieval; retry.", "resource_busy");
}
async function allowedSourcePath(project: ProjectRecord, relPath: string): Promise<string | null> {
  const exclusions = project.snapshot?.exclusions ?? [];
  const absolute = resolve(project.root, relPath);
  if (!withinRoot(project.root, absolute) || excludedFromIndex(relative(project.root, absolute), exclusions)) return null;
  try {
    const actual = await realpath(absolute);
    if (!withinRoot(project.root, actual) || excludedFromIndex(relative(project.root, actual), exclusions)) return null;
    const key = (p: string) => process.platform === "win32" ? p.toLowerCase() : p;
    // Do not follow newly substituted links (including parent-directory links).
    if (key(resolve(actual)) !== key(absolute)) return null;
    const info = await lstat(absolute);
    if (!info.isFile() || info.isSymbolicLink()) return null;
    return absolute;
  } catch { return null; }
}
async function readBoundedSource(path: string, limit: number): Promise<Buffer | null> {
  let handle;
  try {
    handle = await open(path, "r");
    const info = await handle.stat();
    if (!info.isFile() || info.size > limit) return null;
    const buffer = Buffer.alloc(Math.min(limit + 1, info.size + 1));
    let count = 0;
    while (count < buffer.length) {
      const {bytesRead} = await handle.read(buffer, count, buffer.length - count, count);
      if (!bytesRead) break;
      count += bytesRead;
    }
    if (count > limit || count !== info.size || (await handle.stat()).size !== info.size) return null;
    const data = buffer.subarray(0,count);
    if (data.includes(0) || !Buffer.from(data.toString("utf8"),"utf8").equals(data)) return null;
    return data;
  } finally { await handle?.close(); }
}
async function readSymbolEvidence(
  project: ProjectRecord, relPath: string, line: number, endLine: number,
  indexedSha: string | null, includeExcerpt = true,
): Promise<{ excerpt: string | null; evidence_available: boolean; reason?: string } | null> {
  try {
    if (!indexedSha) return null;
    const actual = await allowedSourcePath(project, relPath);
    if (!actual) return null;
    const data = await readBoundedSource(actual, 1024 * 1024);
    if (!data) return null;
    // The index hashes UTF-8 text without a leading BOM. Even a metadata-only
    // match would otherwise return a stale signature for a replacement file.
    const text = data.toString("utf8").replace(/^\uFEFF/, "");
    if (contentVersion(text) !== indexedSha) return null;
    if (!includeExcerpt) return { excerpt: null, evidence_available: false, reason: "excerpts disabled" };
    const lines = text.split(/\r?\n/);
    const start = Math.max(0, line - 1);
    const end = Math.min(lines.length, Math.max(start + 1, Math.min(endLine, start + 8)));
    return { excerpt: lines.slice(start, end).join("\n").slice(0, 2000), evidence_available: true };
  } catch { return null; }
}

function importRows(ctx: ToolContext, projectId: string, path: string): Array<{ module: string; line: number; symbols: string[] }> {
  const rows = ctx.db.query(
    "SELECT module, line, symbols_json FROM project_imports WHERE project_id = ? AND path = ? ORDER BY line LIMIT 40",
  ).all(projectId, path) as Array<{ module: string; line: number; symbols_json: string }>;
  return rows.map((row) => {
    let symbols: string[] = [];
    try { symbols = JSON.parse(row.symbols_json) as string[]; } catch { /* malformed import metadata is non-fatal */ }
    return { module: row.module, line: row.line, symbols };
  });
}

export async function searchSymbols(ctx: ToolContext, args: {
  query: string;
  project?: string;
  kind?: string;
  limit?: number;
  include_excerpt?: boolean;
}): Promise<Record<string, unknown>> {
  const projects = projectIds(ctx, args.project);
  if (projects.length === 0) {
    return { results: [], count: 0, complete: true, approximate: true, reason: "no authorized indexed projects" };
  }
  const byId = new Map(projects.map((project) => [project.id, project]));
  const placeholders = projects.map(() => "?").join(",");
  const limit = Math.max(1, Math.min(50, Math.floor(args.limit ?? 20)));
  const params: Array<string | number> = [ftsQuery(args.query), ...projects.map((project) => project.id)];
  let kindClause = "";
  if (typeof args.kind === "string" && args.kind.length > 0) {
    kindClause = " AND s.kind = ?";
    params.push(args.kind);
  }
  params.push(limit + 1);
  const rows = ctx.db.query(
    `SELECT s.id, s.project_id, s.path, s.name, s.kind, s.line, s.column, s.end_line, s.container, s.signature, pf.sha256 AS indexed_sha,
            bm25(project_symbols_fts, 10.0, 1.0, 3.0, 0.1, 0.1) AS rank
     FROM project_symbols_fts f
     JOIN project_symbols s ON s.id = f.rowid
     LEFT JOIN project_files pf ON pf.project_id = s.project_id AND pf.path = s.path
     WHERE project_symbols_fts MATCH ? AND s.project_id IN (${placeholders})${kindClause}
     ORDER BY rank, s.name, s.path, s.line
     LIMIT ?`,
  ).all(...params) as Array<Record<string, unknown> & { project_id: string; path: string; line: number; end_line: number; indexed_sha: string | null }>;
  const truncated = rows.length > limit;
  const selected = rows.slice(0, limit);
  const includeExcerpt = args.include_excerpt !== false;
  const results = [];
  let evidenceFailures = 0;
  for (const row of selected) {
    const project = byId.get(row.project_id);
    if (!project) continue;
    assertCurrentPolicy(ctx, project);
    const evidence = await readSymbolEvidence(project, row.path, row.line, row.end_line, row.indexed_sha, includeExcerpt);
    if (!evidence) { evidenceFailures++; continue; }
    assertCurrentPolicy(ctx, project);
    results.push({
      project_id: project.id,
      project: project.name,
      path: row.path,
      name: row.name,
      kind: row.kind,
      line: row.line,
      column: row.column,
      end_line: row.end_line,
      container: row.container,
      signature: row.signature,
      rank: row.rank,
      ...evidence,
    });
  }
  for (const project of projects) assertCurrentPolicy(ctx, project);
  return {
    results,
    count: results.length,
    truncated,
    evidence_failures: evidenceFailures,
    complete: !truncated && evidenceFailures === 0 && projects.every((project) => project.snapshot?.index.status === "indexed"),
    approximate: true,
    extraction: "regex-symbol-index",
    index_status: Object.fromEntries(projects.map((project) => [project.id, project.snapshot?.index.status ?? "not_indexed"])),
    reason: truncated ? "result limit reached; narrow the query or raise limit" : undefined,
  };
}

export async function lookupSymbol(ctx: ToolContext, args: {
  project: string;
  name: string;
  kind?: string;
  limit?: number;
  include_imports?: boolean;
}): Promise<Record<string, unknown>> {
  const project = requireAuthorizedProject(ctx, args.project);
  const limit = Math.max(1, Math.min(50, Math.floor(args.limit ?? 20)));
  const parts = args.name.split(".").filter(Boolean);
  const name = parts.length > 1 ? parts[parts.length - 1]! : args.name;
  const container = parts.length > 1 ? parts.slice(0, -1).join(".") : null;
  const params: Array<string | number> = [project.id, name];
  let clause = "project_id = ? AND name = ?";
  if (container) { clause += " AND container = ?"; params.push(container); }
  if (typeof args.kind === "string" && args.kind.length > 0) { clause += " AND kind = ?"; params.push(args.kind); }
  params.push(limit + 1);
  const rows = ctx.db.query(
    `SELECT path, name, kind, line, column, end_line, container, signature, exported, pf.sha256 AS indexed_sha
     FROM project_symbols LEFT JOIN project_files pf USING (project_id, path)
     WHERE ${clause} ORDER BY path, line LIMIT ?`,
  ).all(...params) as Array<Record<string, unknown> & { path: string; line: number; end_line: number; indexed_sha: string | null }>;
  const truncated = rows.length > limit;
  const includeImports = args.include_imports !== false;
  const definitions = [];
  let evidenceFailures = 0;
  for (const row of rows.slice(0, limit)) {
    assertCurrentPolicy(ctx, project);
    const evidence = await readSymbolEvidence(project, row.path, row.line, row.end_line, row.indexed_sha);
    if (!evidence) { evidenceFailures++; continue; }
    assertCurrentPolicy(ctx, project);
    definitions.push({
      project_id: project.id,
      project: project.name,
      path: row.path,
      name: row.name,
      kind: row.kind,
      line: row.line,
      column: row.column,
      end_line: row.end_line,
      container: row.container,
      signature: row.signature,
      exported: Boolean(row.exported),
      ...evidence,
      imports: includeImports ? importRows(ctx, project.id, row.path) : [],
    });
  }
  assertCurrentPolicy(ctx, project);
  return {
    project_id: project.id,
    project: project.name,
    query: args.name,
    definitions,
    count: definitions.length,
    truncated,
    evidence_failures: evidenceFailures,
    complete: !truncated && evidenceFailures === 0 && project.snapshot?.index.status === "indexed",
    approximate: true,
    references_available: false,
    note: "Definitions come from the regex symbol index. References and callers are not semantic and are not claimed as complete.",
    index: project.snapshot?.index,
  };
}

export async function searchText(ctx: ToolContext, args: {
  query: string;
  project?: string;
  limit?: number;
  max_files?: number;
  include_excerpt?: boolean;
}): Promise<Record<string, unknown>> {
  const projects = projectIds(ctx, args.project);
  const limit = Math.max(1, Math.min(50, Math.floor(args.limit ?? 20)));
  const maxFiles = Math.max(1, Math.min(1000, Math.floor(args.max_files ?? 300)));
  const needle = args.query.toLocaleLowerCase();
  if (needle.trim().length < 2) throw new ToolError("text search needs at least two characters", "invalid_arguments");
  const results: Array<Record<string, unknown>> = [];
  let filesScanned = 0;
  let bytesScanned = 0;
  let truncated = false;
  let evidenceFailures = 0;
  for (const project of projects) {
    assertCurrentPolicy(ctx, project);
    // Fetch one extra row to distinguish an exhausted file budget from the
    // end of the actual indexed corpus, including across project boundaries.
    const rows = ctx.db.query(
      "SELECT path FROM project_files WHERE project_id = ? ORDER BY path LIMIT ?",
    ).all(project.id, Math.max(1, maxFiles - filesScanned + 1)) as Array<{ path: string }>;
    for (const row of rows) {
      if (results.length >= limit || filesScanned >= maxFiles || bytesScanned >= 8 * 1024 * 1024) { truncated = true; break; }
      filesScanned++;
      try {
        const actual = await allowedSourcePath(project, row.path);
        if (!actual) { evidenceFailures++; continue; }
        const info = await lstat(actual);
        if (info.size > 1024 * 1024) { evidenceFailures++; continue; }
        if (info.size > 8 * 1024 * 1024 - bytesScanned) { truncated = true; break; }
        const data = await readBoundedSource(actual, Math.min(1024 * 1024, 8 * 1024 * 1024 - bytesScanned));
        if (!data) { evidenceFailures++; continue; }
        bytesScanned += data.byteLength;
        assertCurrentPolicy(ctx, project);
        const text = data.toString("utf8");
        const lines = text.split(/\r?\n/);
        for (let i = 0; i < lines.length; i++) {
          const haystack = lines[i]!.toLocaleLowerCase();
          const at = haystack.indexOf(needle);
          if (at < 0) continue;
          results.push({
            project_id: project.id,
            project: project.name,
            path: row.path,
            line: i + 1,
            column: at + 1,
            text: args.include_excerpt === false ? null : lines[i]!.trim().slice(0, 500).replace(/[\uD800-\uDBFF]$/, ""),
            complete_line: args.include_excerpt !== false && lines[i]!.length <= 500,
          });
          if (results.length >= limit) { truncated = true; break; }
        }
      } catch {
        evidenceFailures++;
      }
    }
  }
  for (const project of projects) assertCurrentPolicy(ctx, project);
  return {
    mode: "text",
    query: args.query,
    results,
    count: results.length,
    truncated,
    complete: !truncated && evidenceFailures === 0 && projects.every((project) => project.snapshot?.index.status === "indexed"),
    approximate: true,
    matching: "case-insensitive literal line match over indexed files",
    evidence_failures: evidenceFailures,
    files_scanned: filesScanned,
    bytes_scanned: bytesScanned,
    index_status: Object.fromEntries(projects.map((project) => [project.id, project.snapshot?.index.status ?? "not_indexed"])),
  };
}

export function projectById(ctx: ToolContext, id: string): ProjectRecord {
  const project = getProject(ctx.db, id);
  if (!project) throw new ToolError(`unknown project: ${id}`, "unknown_project");
  return project;
}
