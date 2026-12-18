import { createHash } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { relative, resolve, sep } from "node:path";
import type { Database } from "bun:sqlite";
import type { ToolContext } from "../tools/types.ts";
import { resolveToolTarget, ToolError } from "../tools/types.ts";
import { detectProject, excludedFromIndex, PROJECT_DEFAULT_EXCLUDES, projectNameFromRoot, withinRoot, type ProjectSnapshot } from "./detect.ts";

export interface ProjectRecord {
  id: string;
  name: string;
  root: string;
  rootKey: string;
  workspace: string | null;
  accessProfile: "owner" | "workspace";
  createdAt: number;
  updatedAt: number;
  snapshot: ProjectSnapshot | null;
  metadataError?: string;
}

interface ProjectRow {
  id: string;
  name: string;
  root: string;
  root_key: string;
  workspace: string | null;
  access_profile: string;
  created_at: number;
  updated_at: number;
  snapshot_json: string;
}

function rootKey(root: string): string {
  const normalized = resolve(root);
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function projectId(root: string): string {
  return "prj_" + createHash("sha256").update(rootKey(root)).digest("hex").slice(0, 16);
}

function rowToRecord(row: ProjectRow): ProjectRecord {
  let snapshot: ProjectSnapshot | null = null;
  let metadataError: string | undefined;
  try {
    snapshot = JSON.parse(row.snapshot_json) as ProjectSnapshot;
    if (!snapshot || snapshot.schema_version !== 1) {
      metadataError = "stored project metadata has an unsupported schema version";
      snapshot = null;
    }
  } catch {
    metadataError = "stored project metadata is not valid JSON";
  }
  return {
    id: row.id,
    name: row.name,
    root: row.root,
    rootKey: row.root_key,
    workspace: row.workspace,
    accessProfile: row.access_profile === "owner" ? "owner" : "workspace",
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    snapshot,
    ...(metadataError ? { metadataError } : {}),
  };
}

export function getProject(db: Database, id: string): ProjectRecord | null {
  const row = db.query("SELECT * FROM projects WHERE id = ?").get(id) as ProjectRow | null;
  return row ? rowToRecord(row) : null;
}

export function getProjectByRoot(db: Database, root: string): ProjectRecord | null {
  const row = db.query("SELECT * FROM projects WHERE root_key = ?").get(rootKey(root)) as ProjectRow | null;
  return row ? rowToRecord(row) : null;
}

export function listProjects(db: Database, limit = 100): ProjectRecord[] {
  const rows = db.query("SELECT * FROM projects ORDER BY name COLLATE NOCASE, id LIMIT ?").all(Math.max(1, Math.min(500, limit))) as ProjectRow[];
  return rows.map(rowToRecord);
}

function canonicalWorkspaceRoot(ctx: ToolContext, name: string): string | null {
  const workspace = ctx.config.workspaces[name];
  if (!workspace) return null;
  try {
    return realpathSync.native(resolve(workspace.path));
  } catch {
    return resolve(workspace.path);
  }
}

export function projectAuthorized(ctx: ToolContext, project: ProjectRecord): boolean {
  if (ctx.config.accessProfile === "owner") return true;
  if (!project.workspace) return false;
  const workspaceRoot = canonicalWorkspaceRoot(ctx, project.workspace);
  if (!workspaceRoot) return false;
  if (!withinRoot(workspaceRoot, project.root)) return false;
  try {
    const actual = realpathSync.native(project.root);
    return withinRoot(workspaceRoot, actual);
  } catch {
    // A missing root must not become an authorization bypass. The stored path
    // was inside the workspace at registration time; containment still holds.
    return withinRoot(workspaceRoot, project.root);
  }
}

export function requireAuthorizedProject(ctx: ToolContext, id: string): ProjectRecord {
  const project = getProject(ctx.db, id);
  if (!project) throw new ToolError(`unknown project: ${id}`, "unknown_project");
  if (!projectAuthorized(ctx, project)) {
    throw new ToolError("project is outside the current workspace authorization", "forbidden");
  }
  if (!project.snapshot) throw new ToolError(project.metadataError ?? "project metadata is unavailable", "project_metadata_invalid");
  return project;
}

export function projectAccessLabel(record: ProjectRecord): string {
  return record.workspace ? `${record.accessProfile}:${record.workspace}` : record.accessProfile;
}

export interface RegisterProjectResult {
  project: ProjectRecord;
  created: boolean;
}

export async function registerProject(
  ctx: ToolContext,
  args: { workspace?: unknown; path: unknown; name?: unknown; excludes?: unknown },
): Promise<RegisterProjectResult> {
  const target = resolveProjectTarget(ctx, args);
  let info;
  try {
    info = statSync(target.absolute);
  } catch (error) {
    throw new ToolError(`project root is not accessible: ${target.absolute}`, "path_not_found");
  }
  if (!info.isDirectory()) throw new ToolError("project root must be a directory", "invalid_arguments");
  const canonicalRoot = realpathSync.native(target.absolute);
  const existing = getProjectByRoot(ctx.db, canonicalRoot);
  if (existing) {
    if (!projectAuthorized(ctx, existing)) {
      throw new ToolError("project is outside the current workspace authorization", "forbidden");
    }
  }

  const name = typeof args.name === "string" && args.name.trim()
    ? args.name.trim().replace(/[\u0000-\u001f]/g, "").slice(0, 120)
    : existing?.name ?? projectNameFromRoot(canonicalRoot);
  if (!name) throw new ToolError("project name must not be empty", "invalid_arguments");

  const snapshot = await detectProject(canonicalRoot, args.excludes ?? existing?.snapshot?.exclusions.filter(x => !PROJECT_DEFAULT_EXCLUDES.includes(x)));
  // A metadata refresh may not silently restore an older exclusion policy.
  const latest = getProjectByRoot(ctx.db, canonicalRoot);
  if (JSON.stringify(latest) !== JSON.stringify(existing))
    throw new ToolError("Project registration changed during refresh; retry.", "resource_busy");
  const policyChanged = !!existing?.snapshot && JSON.stringify(existing.snapshot.exclusions) !== JSON.stringify(snapshot.exclusions);
  if (existing?.snapshot) {
    // Registration refreshes observed metadata; it must not pretend that an
    // existing source index disappeared just because the registry was updated.
    snapshot.index = { ...existing.snapshot.index };
    if (policyChanged && snapshot.index.status !== "not_indexed") snapshot.index.status = "stale";
    for (const warning of existing.snapshot.warnings) {
      if (!snapshot.warnings.includes(warning)) snapshot.warnings.push(warning);
    }
  }
  const now = Date.now();
  const record: ProjectRecord = {
    id: existing?.id ?? projectId(canonicalRoot),
    name,
    root: canonicalRoot,
    rootKey: rootKey(canonicalRoot),
    workspace: typeof args.workspace === "string" && args.workspace.length > 0 ? args.workspace : null,
    accessProfile: ctx.config.accessProfile === "owner" ? "owner" : "workspace",
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
    snapshot,
  };

  if (existing && existing.id !== record.id) {
    throw new ToolError("project identity changed unexpectedly", "project_identity_conflict");
  }
  if (!existing) {
    const collision = getProject(ctx.db, record.id);
    if (collision && collision.rootKey !== record.rootKey) {
      throw new ToolError("project identity hash collision", "project_identity_conflict");
    }
  }

  ctx.db.transaction(() => {
    // Purge excluded cached paths and their FTS/import entries atomically with policy publication.
    const indexed = ctx.db.query("SELECT path FROM project_files WHERE project_id = ?").all(record.id) as Array<{path:string}>;
    for (const {path} of indexed) {
      if (!excludedFromIndex(path, snapshot.exclusions)) continue;
      const ids = ctx.db.query("SELECT id FROM project_symbols WHERE project_id = ? AND path = ?").all(record.id,path) as Array<{id:number}>;
      for (const {id} of ids) ctx.db.run("DELETE FROM project_symbols_fts WHERE rowid = ?", [id]);
      for (const table of ["project_symbols", "project_imports", "project_files"]) ctx.db.run("DELETE FROM " + table + " WHERE project_id = ? AND path = ?", [record.id,path]);
    }
    if (policyChanged) {
      const totals = ctx.db.query("SELECT COUNT(*) AS files, COALESCE(SUM(size),0) AS bytes FROM project_files WHERE project_id = ?").get(record.id) as {files:number;bytes:number};
      const symbols = ctx.db.query("SELECT COUNT(*) AS n FROM project_symbols WHERE project_id = ?").get(record.id) as {n:number};
      Object.assign(snapshot.index, totals, {symbols:symbols.n});
    }
    ctx.db.run(
    `INSERT INTO projects (id, name, root, root_key, workspace, access_profile, created_at, updated_at, snapshot_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(root_key) DO UPDATE SET
       name = excluded.name,
       workspace = excluded.workspace,
       access_profile = excluded.access_profile,
       updated_at = excluded.updated_at,
       snapshot_json = excluded.snapshot_json`,
    [record.id, record.name, record.root, record.rootKey, record.workspace, record.accessProfile, record.createdAt, record.updatedAt, JSON.stringify(snapshot)],
  );
  })();
  return { project: record, created: !existing };
}

function resolveProjectTarget(ctx: ToolContext, args: { workspace?: unknown; path: unknown }) {
  // Reuse the shared resolver so workspace containment, absolute-path rules and
  // profile behavior are identical to the existing filesystem tools.
  return resolveToolTarget(ctx, { workspace: args.workspace, path: args.path }, { mustExist: true });
}

export interface RemoveProjectResult {
  removed: boolean;
  project?: { id: string; name: string; root: string };
  deleted: { symbols: number; imports: number; files: number };
}

export function removeProject(ctx: ToolContext, id: string): RemoveProjectResult {
  const project = requireAuthorizedProject(ctx, id);
  const counts = ctx.db.transaction(() => {
    const symbolRows = ctx.db.query("SELECT id FROM project_symbols WHERE project_id = ?").all(project.id) as Array<{ id: number }>;
    const symbols = symbolRows.length;
    for (const row of symbolRows) ctx.db.run("DELETE FROM project_symbols_fts WHERE rowid = ?", [row.id]);
    const imports = ctx.db.run("DELETE FROM project_imports WHERE project_id = ?", [project.id]).changes;
    const files = ctx.db.run("DELETE FROM project_files WHERE project_id = ?", [project.id]).changes;
    ctx.db.run("DELETE FROM project_symbols WHERE project_id = ?", [project.id]);
    const removed = ctx.db.run("DELETE FROM projects WHERE id = ?", [project.id]).changes;
    return { removed: removed > 0, symbols, imports, files };
  })();
  return {
    removed: counts.removed,
    project: { id: project.id, name: project.name, root: project.root },
    deleted: { symbols: counts.symbols, imports: counts.imports, files: counts.files },
  };
}

export function saveProjectSnapshot(ctx: ToolContext, project: ProjectRecord, snapshot: ProjectSnapshot): void {
  const now = Date.now();
  ctx.db.run("UPDATE projects SET updated_at = ?, snapshot_json = ? WHERE id = ?", [now, JSON.stringify(snapshot), project.id]);
  project.updatedAt = now;
  project.snapshot = snapshot;
}

export function projectIndexSummary(project: ProjectRecord): Record<string, unknown> {
  const index = project.snapshot?.index;
  return {
    status: index?.status ?? "not_indexed",
    schema_version: index?.schema_version ?? 0,
    updated_at: index?.updated_at ?? null,
    head: index?.head ?? null,
    files: index?.files ?? 0,
    symbols: index?.symbols ?? 0,
    bytes: index?.bytes ?? 0,
    errors: index?.errors ?? [],
  };
}

export function projectRootExists(project: ProjectRecord): boolean {
  try {
    return statSync(project.root).isDirectory();
  } catch {
    return false;
  }
}

export function relativeProjectPath(project: ProjectRecord, absolute: string): string | null {
  const rel = relative(project.root, absolute);
  if (rel === "" || (rel !== ".." && !rel.startsWith(".." + sep) && !/^[a-zA-Z]:/.test(rel))) {
    return rel === "" ? "." : rel.split(sep).join("/");
  }
  return null;
}
