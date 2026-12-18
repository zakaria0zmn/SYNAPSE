import { createHash } from "node:crypto";
import { lstat, readdir, readFile, realpath } from "node:fs/promises";
import { extname, join, relative, resolve, sep } from "node:path";
import type { ToolContext } from "../tools/types.ts";
import { ToolError } from "../tools/types.ts";
import { excludedFromIndex, isSecretFile, withinRoot } from "./detect.ts";
import {
  getProject,
  projectAuthorized,
  requireAuthorizedProject,
  saveProjectSnapshot,
  type ProjectRecord,
} from "./registry.ts";

export const PROJECT_INDEX_SCHEMA_VERSION = 1;
const MAX_FILES = 20_000;
const MAX_FILE_BYTES = 1024 * 1024;
const MAX_SCAN_DIRS = 5_000;
const MAX_SCAN_DEPTH = 12;

const LANGUAGE_BY_EXT: Record<string, string> = {
  ".ts": "typescript", ".tsx": "typescript", ".mts": "typescript", ".cts": "typescript",
  ".js": "javascript", ".jsx": "javascript", ".mjs": "javascript", ".cjs": "javascript",
  ".rs": "rust", ".py": "python", ".pyi": "python",
  ".cpp": "cpp", ".cc": "cpp", ".cxx": "cpp", ".c": "c", ".h": "c", ".hpp": "cpp", ".hh": "cpp", ".hxx": "cpp",
  ".cs": "csharp", ".go": "go",
};

export interface SymbolDefinition {
  name: string;
  kind: string;
  line: number;
  column: number;
  end_line: number;
  container: string | null;
  signature: string;
  exported: boolean;
}

export interface ImportReference {
  module: string;
  line: number;
  symbols: string[];
}

interface ScannedFile {
  absolute: string;
  relative: string;
  language: string;
  size: number;
  mtimeMs: number;
}

interface ExistingFile {
  path: string;
  size: number;
  mtime_ms: number;
}

export interface ProjectIndexResult {
  project_id: string;
  project: string;
  root: string;
  status: "indexed" | "partial";
  schema_version: number;
  head: string | null;
  files: number;
  symbols: number;
  imports: number;
  bytes: number;
  unchanged: number;
  added: number;
  updated: number;
  removed: number;
  skipped: { excluded: number; secret: number; large: number; symlink: number; outside: number; binary: number; unsupported: number };
  truncated: boolean;
  errors: string[];
  limits: { max_files: number; max_file_bytes: number };
  elapsed_ms: number;
}

function sha256(data: Buffer | string): string {
  return "sha256:" + createHash("sha256").update(data).digest("hex");
}

function isBinary(text: string): boolean {
  const limit = Math.min(text.length, 8192);
  for (let i = 0; i < limit; i++) if (text.charCodeAt(i) === 0) return true;
  return false;
}

function stripStringsAndComments(line: string): string {
  let out = "";
  let quote: string | null = null;
  let escaped = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (quote) {
      if (escaped) { escaped = false; continue; }
      if (ch === "\\") { escaped = true; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") { quote = ch; continue; }
    if (ch === "/" && line[i + 1] === "/") break;
    if (ch === "/" && line[i + 1] === "*") break;
    out += ch;
  }
  return out;
}

function braceEnd(lines: string[], start: number): number {
  let depth = 0;
  let seen = false;
  const limit = Math.min(lines.length, start + 1200);
  for (let i = start; i < limit; i++) {
    const line = stripStringsAndComments(lines[i]!);
    for (const ch of line) {
      if (ch === "{") { depth++; seen = true; }
      else if (ch === "}") {
        depth--;
        if (seen && depth <= 0) return i + 1;
      }
    }
  }
  return Math.min(lines.length, start + 80);
}

function pythonEnd(lines: string[], start: number): number {
  const base = (lines[start]!.match(/^\s*/) ?? [""])[0]!.length;
  const limit = Math.min(lines.length, start + 1200);
  for (let i = start + 1; i < limit; i++) {
    const line = lines[i]!;
    if (!line.trim() || line.trimStart().startsWith("#")) continue;
    const indent = (line.match(/^\s*/) ?? [""])[0]!.length;
    if (indent <= base) return i;
  }
  return limit;
}

function lineColumn(lines: string[], index: number, name: string): number {
  const at = lines[index]!.indexOf(name);
  return at >= 0 ? at + 1 : 1;
}

function signatureOf(lines: string[], index: number): string {
  return lines[index]!.trim().replace(/\s*\{\s*$/, "").slice(0, 300);
}

function pushSymbol(
  out: SymbolDefinition[],
  seen: Set<string>,
  lines: string[],
  index: number,
  name: string,
  kind: string,
  container: string | null,
  exported: boolean,
  endLine: number,
) {
  if (out.length >= 5000 || !name || name.length > 200) return;
  const key = `${kind}\0${name}\0${index + 1}`;
  if (seen.has(key)) return;
  seen.add(key);
  out.push({
    name,
    kind,
    line: index + 1,
    column: lineColumn(lines, index, name),
    end_line: Math.max(index + 1, endLine),
    container,
    signature: signatureOf(lines, index),
    exported,
  });
}

function extractTypeScript(lines: string[]): SymbolDefinition[] {
  const out: SymbolDefinition[] = [];
  const seen = new Set<string>();
  let classContext: { name: string; depth: number } | null = null;
  let depth = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const cleaned = stripStringsAndComments(line);
    const exportPrefix = /^\s*export\s+/.test(line);
    const classMatch = /^\s*(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/.exec(line);
    if (classMatch) {
      pushSymbol(out, seen, lines, i, classMatch[1]!, "class", null, exportPrefix, braceEnd(lines, i));
      if (classContext == null || depth <= classContext.depth) classContext = { name: classMatch[1]!, depth };
    }
    const fn = /^\s*(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/.exec(line);
    if (fn) pushSymbol(out, seen, lines, i, fn[1]!, "function", null, exportPrefix, braceEnd(lines, i));
    const decl = /^\s*(?:export\s+)?(?:declare\s+)?(?:abstract\s+)?(?:interface|type|enum|namespace|module)\s+([A-Za-z_$][\w$]*)/.exec(line);
    if (decl) {
      const kind = /\binterface\b/.test(line) ? "interface" : /\btype\b/.test(line) ? "type"
        : /\benum\b/.test(line) ? "enum" : "namespace";
      pushSymbol(out, seen, lines, i, decl[1]!, kind, null, exportPrefix, braceEnd(lines, i));
    }
    const variable = /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s*)?(?:function\b|\([^)]*\)\s*=>|[A-Za-z_$][\w$]*\s*=>)/.exec(line);
    if (variable) pushSymbol(out, seen, lines, i, variable[1]!, "function", null, exportPrefix, braceEnd(lines, i));
    if (classContext && depth > classContext.depth) {
      const method = /^\s+(?:(?:public|private|protected|static|async|readonly|override|abstract|declare|get|set)\s+)*([A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\s*\([^;{}]*\)\s*(?::[^={]+)?\s*\{/.exec(cleaned);
      if (method && !["if", "for", "while", "switch", "catch", "constructor"].includes(method[1]!)) {
        pushSymbol(out, seen, lines, i, method[1]!, "method", classContext.name, false, braceEnd(lines, i));
      }
    }
    for (const ch of cleaned) {
      if (ch === "{") depth++;
      else if (ch === "}") {
        depth--;
        if (classContext && depth <= classContext.depth) classContext = null;
      }
    }
  }
  return out;
}

function extractPython(lines: string[]): SymbolDefinition[] {
  const out: SymbolDefinition[] = [];
  const seen = new Set<string>();
  const classes: Array<{ name: string; indent: number }> = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (!line.trim() || line.trimStart().startsWith("#")) continue;
    const indent = (line.match(/^\s*/) ?? [""])[0]!.length;
    while (classes.length > 0 && indent <= classes[classes.length - 1]!.indent) classes.pop();
    const cls = /^\s*class\s+([A-Za-z_]\w*)/.exec(line);
    if (cls) {
      pushSymbol(out, seen, lines, i, cls[1]!, "class", null, !cls[1]!.startsWith("_"), pythonEnd(lines, i));
      classes.push({ name: cls[1]!, indent });
      continue;
    }
    const fn = /^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)/.exec(line);
    if (fn) {
      const container = classes.length > 0 ? classes[classes.length - 1]!.name : null;
      pushSymbol(out, seen, lines, i, fn[1]!, container ? "method" : "function", container, !fn[1]!.startsWith("_"), pythonEnd(lines, i));
    }
  }
  return out;
}

function extractRust(lines: string[]): SymbolDefinition[] {
  const out: SymbolDefinition[] = [];
  const seen = new Set<string>();
  let implContext: { name: string; depth: number } | null = null;
  let depth = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const pub = /^\s*pub(?:\([^)]*\))?\s+/.test(line);
    const impl = /^\s*(?:unsafe\s+)?impl(?:<[^>]*>)?\s+(?:[^\s]+\s+for\s+)?([A-Za-z_]\w*)/.exec(line);
    if (impl) implContext = { name: impl[1]!, depth };
    const fn = /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:const\s+)?(?:async\s+)?(?:unsafe\s+)?fn\s+([A-Za-z_]\w*)/.exec(line);
    if (fn) pushSymbol(out, seen, lines, i, fn[1]!, implContext && depth > implContext.depth ? "method" : "function", implContext?.name ?? null, pub, braceEnd(lines, i));
    const item = /^\s*(?:pub(?:\([^)]*\))?\s+)?(struct|enum|trait|type|mod)\s+([A-Za-z_]\w*)/.exec(line);
    if (item) pushSymbol(out, seen, lines, i, item[2]!, item[1]!, null, pub, braceEnd(lines, i));
    const constant = /^\s*(?:pub(?:\([^)]*\))?\s+)?(const|static)\s+([A-Z_][A-Z0-9_]*)/.exec(line);
    if (constant) pushSymbol(out, seen, lines, i, constant[2]!, constant[1]!, null, pub, i + 1);
    for (const ch of stripStringsAndComments(line)) {
      if (ch === "{") depth++;
      else if (ch === "}") {
        depth--;
        if (implContext && depth <= implContext.depth) implContext = null;
      }
    }
  }
  return out;
}

function extractCpp(lines: string[]): SymbolDefinition[] {
  const out: SymbolDefinition[] = [];
  const seen = new Set<string>();
  let namespace: string | null = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const ns = /^\s*namespace\s+([A-Za-z_]\w*)/.exec(line);
    if (ns) namespace = ns[1]!;
    const type = /^\s*(?:template\s*<[^>]*>\s*)?(class|struct|enum(?:\s+class)?|union)\s+([A-Za-z_]\w*)/.exec(line);
    if (type) pushSymbol(out, seen, lines, i, type[2]!, type[1]!.startsWith("class") ? "class" : type[1]!, namespace, true, braceEnd(lines, i));
    const fn = /^\s*(?:[\w:<>~*&]+\s+)+([A-Za-z_]\w*)\s*\([^;{}]*\)\s*(?:const)?\s*(?:noexcept)?\s*\{/.exec(stripStringsAndComments(line));
    if (fn && !["if", "for", "while", "switch", "catch", "return", "sizeof"].includes(fn[1]!)) {
      pushSymbol(out, seen, lines, i, fn[1]!, "function", namespace, true, braceEnd(lines, i));
    }
  }
  return out;
}

export function extractSymbols(text: string, language: string): SymbolDefinition[] {
  const lines = text.split(/\r?\n/);
  if (language === "typescript" || language === "javascript") return extractTypeScript(lines);
  if (language === "python") return extractPython(lines);
  if (language === "rust") return extractRust(lines);
  if (language === "cpp" || language === "c") return extractCpp(lines);
  return [];
}

export function extractImports(text: string, language: string): ImportReference[] {
  const out: ImportReference[] = [];
  const seen = new Set<string>();
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    let module: string | null = null;
    let symbols: string[] = [];
    if (language === "typescript" || language === "javascript") {
      const match = /(?:import\s+(?:type\s+)?(?:[\s\S]*?)\s+from\s+|import\s+|require\s*\(\s*)["']([^"']+)["']/.exec(line);
      if (match) {
        module = match[1]!;
        const named = /import\s+(?:type\s+)?\{([^}]+)\}/.exec(line);
        symbols = named ? named[1]!.split(",").map((s) => s.trim().split(/\s+as\s+/)[0]!).filter(Boolean) : [];
      }
    } else if (language === "python") {
      const from = /^\s*from\s+([A-Za-z0-9_.]+)\s+import\s+(.+)$/.exec(line);
      const plain = /^\s*import\s+([A-Za-z0-9_., ]+)$/.exec(line);
      if (from) { module = from[1]!; symbols = from[2]!.split(",").map((s) => s.trim()).filter(Boolean); }
      else if (plain) { module = plain[1]!; symbols = plain[1]!.split(",").map((s) => s.trim()).filter(Boolean); }
    } else if (language === "rust") {
      const use = /^\s*(?:pub\s+)?use\s+([^;]+);/.exec(line);
      if (use) { module = use[1]!.trim(); symbols = []; }
    } else if (language === "cpp" || language === "c") {
      const include = /^\s*#include\s+[<"]([^>"]+)[>"]/.exec(line);
      if (include) { module = include[1]!; symbols = []; }
    }
    if (!module) continue;
    const key = `${module}\0${i + 1}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ module: module.slice(0, 500), line: i + 1, symbols: symbols.slice(0, 20) });
    if (out.length >= 500) break;
  }
  return out;
}

async function scanSourceFiles(root: string, excludes: readonly string[], maxFiles: number): Promise<{
  files: ScannedFile[];
  skipped: ProjectIndexResult["skipped"];
  truncated: boolean;
}> {
  const files: ScannedFile[] = [];
  const skipped = { excluded: 0, secret: 0, large: 0, symlink: 0, outside: 0, binary: 0, unsupported: 0 };
  const queue: Array<{ dir: string; depth: number }> = [{ dir: root, depth: 0 }];
  let dirs = 0;
  let truncated = false;
  while (queue.length > 0) {
    if (dirs++ >= MAX_SCAN_DIRS || files.length >= maxFiles) { truncated = true; break; }
    const current = queue.shift()!;
    let entries;
    try {
      entries = await readdir(current.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (files.length >= maxFiles) { truncated = true; break; }
      const absolute = join(current.dir, entry.name);
      if (entry.isSymbolicLink()) { skipped.symlink++; continue; }
      if (entry.isDirectory()) {
        if (entry.name.startsWith(".") || excludedFromIndex(relative(root, absolute), excludes)) {
          skipped.excluded++;
          continue;
        }
        if (current.depth >= MAX_SCAN_DEPTH) continue;
        queue.push({ dir: absolute, depth: current.depth + 1 });
        continue;
      }
      if (!entry.isFile()) continue;
      if (isSecretFile(entry.name)) { skipped.secret++; continue; }
      const language = LANGUAGE_BY_EXT[extname(entry.name).toLowerCase()];
      if (!language) { skipped.unsupported++; continue; }
      if (excludedFromIndex(relative(root, absolute), excludes)) { skipped.excluded++; continue; }
      let info;
      try {
        info = await lstat(absolute);
      } catch {
        continue;
      }
      if (info.isSymbolicLink()) { skipped.symlink++; continue; }
      if (!info.isFile()) continue;
      if (info.size > MAX_FILE_BYTES) { skipped.large++; continue; }
      try {
        const actual = await realpath(absolute);
        if (!withinRoot(root, actual)) { skipped.outside++; continue; }
        if (excludedFromIndex(relative(root, actual), excludes)) { skipped.excluded++; continue; }
        files.push({
          absolute: actual,
          relative: relative(root, actual).split(sep).join("/"),
          language,
          size: info.size,
          mtimeMs: info.mtimeMs,
        });
      } catch {
        skipped.outside++;
      }
    }
    if (truncated) break;
  }
  return { files, skipped, truncated };
}

function removeFileIndex(db: ToolContext["db"], projectId: string, path: string): void {
  const ids = db.query("SELECT id FROM project_symbols WHERE project_id = ? AND path = ?").all(projectId, path) as Array<{ id: number }>;
  for (const row of ids) db.run("DELETE FROM project_symbols_fts WHERE rowid = ?", [row.id]);
  db.run("DELETE FROM project_symbols WHERE project_id = ? AND path = ?", [projectId, path]);
  db.run("DELETE FROM project_imports WHERE project_id = ? AND path = ?", [projectId, path]);
}

function indexOneFile(db: ToolContext["db"], projectId: string, file: ScannedFile, content: string): { symbols: number; imports: number } {
  const symbols = extractSymbols(content, file.language);
  const imports = extractImports(content, file.language);
  const sha = sha256(content);
  const now = Date.now();
  const tx = db.transaction(() => {
    removeFileIndex(db, projectId, file.relative);
    for (const symbol of symbols) {
      const result = db.run(
        `INSERT INTO project_symbols (project_id, path, name, kind, line, column, end_line, container, signature, exported)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [projectId, file.relative, symbol.name, symbol.kind, symbol.line, symbol.column, symbol.end_line, symbol.container, symbol.signature, symbol.exported ? 1 : 0],
      );
      const id = Number(result.lastInsertRowid);
      db.run(
        "INSERT INTO project_symbols_fts (rowid, name, path, signature, kind, container, project_id) VALUES (?, ?, ?, ?, ?, ?, ?)",
        [id, symbol.name, file.relative, symbol.signature, symbol.kind, symbol.container ?? "", projectId],
      );
    }
    for (const imp of imports) {
      db.run(
        "INSERT OR REPLACE INTO project_imports (project_id, path, module, line, symbols_json) VALUES (?, ?, ?, ?, ?)",
        [projectId, file.relative, imp.module, imp.line, JSON.stringify(imp.symbols)],
      );
    }
    db.run(
      `INSERT INTO project_files (project_id, path, language, size, mtime_ms, sha256, indexed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(project_id, path) DO UPDATE SET
         language = excluded.language, size = excluded.size, mtime_ms = excluded.mtime_ms,
         sha256 = excluded.sha256, indexed_at = excluded.indexed_at`,
      [projectId, file.relative, file.language, file.size, file.mtimeMs, sha, now],
    );
  });
  tx();
  return { symbols: symbols.length, imports: imports.length };
}

export async function indexProject(ctx: ToolContext, args: {
  project: string;
  force?: boolean;
  max_files?: number;
  max_file_bytes?: number;
  signal?: AbortSignal;
}): Promise<ProjectIndexResult> {
  const started = performance.now();
  const project = requireAuthorizedProject(ctx, args.project);
  if (!project.snapshot) throw new ToolError("project metadata is unavailable", "project_metadata_invalid");
  const maxFiles = Math.max(1, Math.min(MAX_FILES, Math.floor(args.max_files ?? 5000)));
  const maxFileBytes = Math.max(1024, Math.min(MAX_FILE_BYTES, Math.floor(args.max_file_bytes ?? 512 * 1024)));
  const excludes = project.snapshot.exclusions ?? [];
  const force = args.force === true;
  const assertPolicy = () => {
    const current = requireAuthorizedProject(ctx, project.id);
    if (current.updatedAt !== project.updatedAt || JSON.stringify(current.snapshot?.exclusions) !== JSON.stringify(excludes))
      throw new ToolError("Project registration changed during indexing; retry.", "resource_busy");
  };
  const scan = await scanSourceFiles(project.root, excludes, maxFiles);
  assertPolicy();
  const existingRows = ctx.db.query("SELECT path, size, mtime_ms FROM project_files WHERE project_id = ?").all(project.id) as ExistingFile[];
  const existing = new Map(existingRows.map((row) => [row.path, row]));
  const seen = new Set<string>();
  const errors: string[] = [];
  let unchanged = 0;
  let added = 0;
  let updated = 0;
  let symbols = 0;
  let imports = 0;
  let bytes = 0;

  for (const file of scan.files) {
    args.signal?.throwIfAborted();
    assertPolicy();
    seen.add(file.relative);
    const old = existing.get(file.relative);
    bytes += file.size;
    if (!force && old && old.size === file.size && old.mtime_ms === file.mtimeMs) {
      unchanged++;
      continue;
    }
    let text: string;
    try {
      const data = await readFile(file.absolute);
      if (data.byteLength > maxFileBytes) {
        errors.push(`${file.relative}: file exceeds the configured byte limit and was not indexed`);
        continue;
      }
      if (data.subarray(0, 8192).includes(0)) {
        errors.push(`${file.relative}: binary content was not indexed`);
        continue;
      }
      text = data.toString("utf8");
      if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    } catch (error) {
      errors.push(`${file.relative}: ${error instanceof Error ? error.message : String(error)}`);
      continue;
    }
    try {
      assertPolicy();
      const counts = indexOneFile(ctx.db, project.id, file, text);
      symbols += counts.symbols;
      imports += counts.imports;
      if (old) updated++; else added++;
    } catch (error) {
      errors.push(`${file.relative}: index transaction failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  assertPolicy();
  let removed = 0;
  if (!scan.truncated) {
    for (const old of existing.keys()) {
      if (seen.has(old)) continue;
      removeFileIndex(ctx.db, project.id, old);
      ctx.db.run("DELETE FROM project_files WHERE project_id = ? AND path = ?", [project.id, old]);
      removed++;
    }
  } else {
    for (const [path, row] of existing) {
      if (seen.has(path)) bytes += row.size;
    }
  }

  const totals = ctx.db.query(
    "SELECT COUNT(*) AS files, COALESCE(SUM(size),0) AS bytes FROM project_files WHERE project_id = ?",
  ).get(project.id) as { files: number; bytes: number };
  const symbolTotal = ctx.db.query("SELECT COUNT(*) AS n FROM project_symbols WHERE project_id = ?").get(project.id) as { n: number };
  const importTotal = ctx.db.query("SELECT COUNT(*) AS n FROM project_imports WHERE project_id = ?").get(project.id) as { n: number };
  let head: string | null = null;
  try {
    const { gitRepoAt, gitTopLevelAt } = await import("../tools/git-inspect.ts");
    const top = await gitTopLevelAt(project.root);
    if (resolve(top).toLowerCase() === resolve(project.root).toLowerCase()) {
      head = (await gitRepoAt(project.root)).head;
    }
  } catch { /* non-Git projects are valid */ }
  assertPolicy();
  const status: "indexed" | "partial" = errors.length === 0 && !scan.truncated ? "indexed" : "partial";
  project.snapshot.index = {
    schema_version: PROJECT_INDEX_SCHEMA_VERSION,
    status,
    updated_at: Date.now(),
    head,
    files: totals.files,
    symbols: symbolTotal.n,
    bytes: totals.bytes,
    errors: errors.slice(0, 20),
    limits: { max_files: maxFiles, max_file_bytes: maxFileBytes, scan_truncated: scan.truncated, force },
  };
  if (scan.truncated) project.snapshot.warnings = [...new Set([...project.snapshot.warnings, "Index scan reached its file/directory limit; deleted-file reconciliation was skipped."])];
  project.snapshot.observed_at = Date.now();
  saveProjectSnapshot(ctx, project, project.snapshot);
  return {
    project_id: project.id,
    project: project.name,
    root: project.root,
    status,
    schema_version: PROJECT_INDEX_SCHEMA_VERSION,
    head,
    files: totals.files,
    symbols: symbolTotal.n,
    imports: importTotal.n,
    bytes: totals.bytes,
    unchanged,
    added,
    updated,
    removed,
    skipped: scan.skipped,
    truncated: scan.truncated,
    errors: errors.slice(0, 20),
    limits: { max_files: maxFiles, max_file_bytes: maxFileBytes },
    elapsed_ms: Math.round(performance.now() - started),
  };
}

export function indexFreshness(project: ProjectRecord, currentHead: string | null): "fresh" | "stale" | "not_indexed" | "partial" | "unknown" {
  const index = project.snapshot?.index;
  if (!index || index.status === "not_indexed") return "not_indexed";
  if (index.status === "partial" || index.status === "error") return "partial";
  if (index.status === "stale") return "stale";
  if (!currentHead || !index.head) return "unknown";
  return index.head === currentHead ? "fresh" : "stale";
}

export function projectIndexedProjectIds(ctx: ToolContext): string[] {
  const rows = ctx.db.query("SELECT id FROM projects").all() as Array<{ id: string }>;
  return rows.filter((row) => {
    const project = getProject(ctx.db, row.id);
    return project ? projectAuthorized(ctx, project) : false;
  }).map((row) => row.id);
}
