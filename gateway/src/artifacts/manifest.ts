import { randomUUID } from "node:crypto";
import { lstat, realpath } from "node:fs/promises";
import { basename, isAbsolute } from "node:path";
import { z } from "zod";
import { getProject, projectAuthorized } from "../projects/registry.ts";
import { fileVersionToken } from "../tools/binary.ts";
import { inspectArtifact, type ArtifactInspection } from "./inspect.ts";
import {
  errorPayload,
  ok,
  resolveToolTarget,
  ToolError,
  type ToolContext,
  type ToolDef,
} from "../tools/types.ts";

const MAX_ARTIFACTS_PER_OWNER = 5000;
const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_TIMEOUT_MS = 120_000;

export type ArtifactState = "unverified" | "verified" | "stale" | "changed" | "missing" | "metadata_error" | "not_checked";

interface ArtifactRecord {
  artifact_id: string;
  owner_sub: string;
  access_profile: string;
  workspace: string | null;
  display_name: string;
  display_path: string;
  source_path: string;
  source_path_key: string;
  size_bytes: number;
  media_type: string | null;
  format: string | null;
  sha256: string | null;
  version_token: string;
  verification_status: string;
  registered_at: number;
  updated_at: number;
  verified_at: number | null;
  originating_job_id: string | null;
  project_id: string | null;
  delivery_status: string | null;
}

interface ArtifactView {
  artifact_id: string;
  display_name: string;
  source_path: string;
  display_path: string;
  workspace: string | null;
  access_profile: string;
  size_bytes: number;
  media_type: string | null;
  format: string | null;
  sha256: string | null;
  version_token: string;
  verification_status: "unverified" | "verified";
  state: ArtifactState;
  current_size: number | null;
  current_version: string | null;
  registered_at: string;
  updated_at: string;
  verified_at: string | null;
  originating_job_id: string | null;
  project_id: string | null;
  delivery_status: string | null;
  delivery_evidence: string | null;
  error: { code: string; message: string } | null;
}

function artifactId(): string {
  return "art_" + randomUUID().replace(/-/g, "").slice(0, 24);
}

function pathKey(path: string): string {
  return process.platform === "win32" ? path.toLowerCase() : path;
}

function parseRow(row: any): ArtifactRecord {
  if (!row || typeof row.artifact_id !== "string" || !/^art_[a-f0-9]{24}$/.test(row.artifact_id)) {
    throw new ToolError("Artifact metadata record has an invalid identifier", "artifact_metadata_invalid");
  }
  if (typeof row.owner_sub !== "string" || !row.owner_sub || typeof row.source_path !== "string"
    || typeof row.display_path !== "string" || typeof row.display_name !== "string"
    || !Number.isSafeInteger(row.size_bytes) || row.size_bytes < 0
    || typeof row.version_token !== "string" || !/^[a-f0-9]{64}$/.test(row.version_token)
    || (row.sha256 !== null && (typeof row.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(row.sha256)))
    || !["unverified", "verified"].includes(row.verification_status)) {
    throw new ToolError("Artifact metadata record is invalid", "artifact_metadata_invalid");
  }
  return row as ArtifactRecord;
}

function rowById(ctx: ToolContext, id: string): ArtifactRecord {
  const row = ctx.db.query("SELECT * FROM artifacts WHERE artifact_id = ? AND owner_sub = ?").get(id, ctx.principal.sub);
  if (!row) throw new ToolError("Artifact metadata was not found", "artifact_not_found");
  return parseRow(row);
}

function authorizedTarget(ctx: ToolContext, record: ArtifactRecord, mustExist: boolean, checkPath = true) {
  if (record.owner_sub !== ctx.principal.sub) throw new ToolError("Artifact belongs to a different owner", "forbidden");
  if (record.access_profile !== ctx.config.accessProfile) {
    throw new ToolError("Artifact was registered under a different access profile; re-register it in the current profile", "forbidden");
  }
  if (record.project_id) {
    const project = getProject(ctx.db, record.project_id);
    if (!project || !projectAuthorized(ctx, project)) throw new ToolError("Originating project no longer authorized", "forbidden");
  }
  // Owner access has no workspace jail. Registered source_path was canonical at
  // registration, so listing does not need a filesystem realpath per record.
  // Every record is still authorized; this removes only the repeated path walk.
  if (ctx.config.accessProfile === "owner" && !mustExist && !checkPath) {
    if (!isAbsolute(record.source_path)) throw new ToolError("Artifact source path is not absolute", "forbidden");
    return { absolute: record.source_path, display: record.display_path, root: record.source_path };
  }
  try {
    const target = resolveToolTarget(ctx, { workspace: record.workspace ?? undefined, path: record.display_path }, { mustExist });
    if (pathKey(target.absolute) !== pathKey(record.source_path)) throw new ToolError("Registered source no longer resolves to its authorized path", "forbidden");
    return target;
  } catch (error) {
    if (mustExist && (error as {code?:string}).code === "ENOENT") throw error;
    throw new ToolError("Artifact source is not authorized under the current configuration", "forbidden");
  }
}

/** An old receipt proves what ran, not whether its registration is still accessible. */
export function assertArtifactReference(ctx: ToolContext, id: string, sourcePath: string): void {
  const current = rowById(ctx, id);
  authorizedTarget(ctx, current, false, false);
  if (current.source_path !== sourcePath) throw new ToolError("Artifact binding changed", "forbidden");
}

async function currentIdentity(ctx: ToolContext, record: ArtifactRecord): Promise<{
  state: ArtifactState;
  current_size: number | null;
  current_version: string | null;
  error: { code: string; message: string } | null;
}> {
  let target;
  try {
    target = await authorizedTarget(ctx, record, false, false);
  } catch (error) {
    throw error;
  }
  try {
    const info = await lstat(target.absolute, { bigint: true });
    if (info.isSymbolicLink()) {
      return {
        state: "changed", current_size: Number(info.size), current_version: null,
        error: { code: "symlink_not_supported", message: "Source path became a symbolic link" },
      };
    }
    if (!info.isFile()) {
      return {
        state: "changed", current_size: Number(info.size), current_version: null,
        error: { code: "not_file", message: "Source path is no longer a regular file" },
      };
    }
    const version = await fileVersionFromStat(info);
    const size = Number(info.size);
    if (version !== record.version_token || size !== record.size_bytes) {
      return {
        state: record.verification_status === "verified" ? "changed" : "stale",
        current_size: size, current_version: version, error: null,
      };
    }
    return {
      state: record.verification_status === "verified" ? "verified" : "unverified",
      current_size: size, current_version: version, error: null,
    };
  } catch (error: any) {
    if (error?.code === "ENOENT") return { state: "missing", current_size: null, current_version: null, error: null };
    return { state: "metadata_error", current_size: null, current_version: null, error: errorPayload(error, true) };
  }
}

async function fileVersionFromStat(info: any): Promise<string> {
  const big = (value: bigint | number) => typeof value === "bigint" ? value : BigInt(value);
  return fileVersionToken({
    dev: big(info.dev), ino: big(info.ino), size: big(info.size),
    mtimeNs: big(info.mtimeNs), ctimeNs: big(info.ctimeNs),
  });
}

function view(record: ArtifactRecord, state: Awaited<ReturnType<typeof currentIdentity>>): ArtifactView {
  return {
    artifact_id: record.artifact_id,
    display_name: record.display_name,
    source_path: record.source_path,
    display_path: record.display_path,
    workspace: record.workspace,
    access_profile: record.access_profile,
    size_bytes: record.size_bytes,
    media_type: record.media_type,
    format: record.format,
    sha256: record.sha256,
    version_token: record.version_token,
    verification_status: record.verification_status as "unverified" | "verified",
    state: state.state,
    current_size: state.current_size,
    current_version: state.current_version,
    registered_at: new Date(record.registered_at).toISOString(),
    updated_at: new Date(record.updated_at).toISOString(),
    verified_at: record.verified_at === null ? null : new Date(record.verified_at).toISOString(),
    originating_job_id: record.originating_job_id,
    project_id: record.project_id,
    delivery_status: record.delivery_status,
    delivery_evidence: record.delivery_status ? "connector/private-download evidence only; not proof of client receipt" : null,
    error: state.error,
  };
}

function artifactText(value: ArtifactView): string {
  const sha = value.sha256 ? value.sha256.slice(0, 16) + "…" : "sha256=not-verified";
  return `${value.artifact_id} | ${value.display_name} | ${value.size_bytes} B | ${value.media_type ?? "unknown"} | ${value.state} | ${sha} | ${value.display_path}`;
}

export async function registerArtifact(ctx: ToolContext, args: Record<string, unknown>): Promise<ArtifactView> {
  const inputPath = args.path as string;
  const timeoutMs = (args.timeout_ms as number | undefined) ?? DEFAULT_TIMEOUT_MS;
  const verify = Boolean(args.verify);
  const target = resolveToolTarget(ctx, {
    workspace: args.workspace as string | undefined,
    cwd: args.cwd as string | undefined,
    path: inputPath,
  }, { mustExist: false });
  const before = await lstat(target.absolute, { bigint: true });
  if (before.isSymbolicLink()) throw new ToolError("Artifact registration refuses symbolic links and junctions", "symlink_not_supported");
  if (!before.isFile()) throw new ToolError("Artifact path is not a regular file", "not_file");
  const canonical = await realpath(target.absolute);
  const key = pathKey(canonical);

  const existingRow = ctx.db.query(
    "SELECT * FROM artifacts WHERE owner_sub = ? AND source_path_key = ?",
  ).get(ctx.principal.sub, key);
  const existing = existingRow ? parseRow(existingRow) : null;
  if (!existing) {
    const count = ctx.db.query("SELECT COUNT(*) AS n FROM artifacts WHERE owner_sub = ?").get(ctx.principal.sub) as { n: number };
    if (count.n >= MAX_ARTIFACTS_PER_OWNER) {
      throw new ToolError(`Artifact metadata limit reached (${MAX_ARTIFACTS_PER_OWNER}); remove unused records`, "artifact_limit");
    }
  }

  let projectId: string | null = typeof args.project_id === "string" && args.project_id ? args.project_id : existing?.project_id ?? null;
  if (projectId) {
    const project = getProject(ctx.db, projectId);
    if (!project) throw new ToolError("Originating project was not found", "project_not_found");
    if (!projectAuthorized(ctx, project)) throw new ToolError("Originating project is not authorized", "forbidden");
  }
  const jobId = typeof args.originating_job_id === "string" && args.originating_job_id ? args.originating_job_id : existing?.originating_job_id ?? null;
  if (jobId && !ctx.db.query("SELECT 1 AS present FROM jobs WHERE id = ?").get(jobId)) {
    throw new ToolError("Originating job was not found", "job_not_found");
  }

  const output = await inspectArtifact(ctx, { path: inputPath }, {
    workspace: args.workspace as string | undefined,
    cwd: args.cwd as string | undefined,
    computeSha256: verify,
    previewBytes: 0,
    maxArchiveEntries: 10,
    maxHashBytes: 1024 * 1024 * 1024,
  }, AbortSignal.timeout(timeoutMs));
  const inspection: ArtifactInspection = output.inspection;
  if (output.mismatch) throw new ToolError("Artifact SHA-256 mismatch", "checksum_mismatch");
  if (pathKey(inspection.absolute_path) !== key) throw new ToolError("Artifact source changed during registration", "file_changed");
  const currentTarget = resolveToolTarget(ctx, {path:inputPath, workspace:args.workspace, cwd:args.cwd}, {mustExist:true});
  if (pathKey(currentTarget.absolute) !== key) throw new ToolError("Artifact authorization changed during registration", "forbidden");
  const latest = ctx.db.query("SELECT * FROM artifacts WHERE owner_sub = ? AND source_path_key = ?").get(ctx.principal.sub,key);
  if (JSON.stringify(latest ?? null) !== JSON.stringify(existing)) throw new ToolError("Artifact metadata changed during registration; retry", "resource_busy");
  if (!existing && (ctx.db.query("SELECT COUNT(*) AS n FROM artifacts WHERE owner_sub = ?").get(ctx.principal.sub) as {n:number}).n >= MAX_ARTIFACTS_PER_OWNER) throw new ToolError("Artifact metadata limit reached", "artifact_limit");

  const now = Date.now();
  const unchanged = existing !== null && existing.size_bytes === inspection.size && existing.version_token === inspection.version_token;
  const sha = verify ? inspection.verification.sha256 : unchanged ? existing?.sha256 ?? null : null;
  const verification = sha ? "verified" : "unverified";
  const verifiedAt = sha ? (verify ? now : existing?.verified_at ?? null) : null;
  const id = existing?.artifact_id ?? artifactId();
  const displayName = typeof args.name === "string" && args.name.trim()
    ? args.name.trim().replace(/[\u0000-\u001f]/g, "").slice(0, 200)
    : existing?.display_name ?? basename(canonical);
  if (!displayName) throw new ToolError("Artifact display name must not be empty", "invalid_arguments");

  ctx.db.run(
    `INSERT INTO artifacts (
      artifact_id, owner_sub, access_profile, workspace, display_name, display_path, source_path,
      source_path_key, size_bytes, media_type, format, sha256, version_token, verification_status,
      registered_at, updated_at, verified_at, originating_job_id, project_id, delivery_status
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(owner_sub, source_path_key) DO UPDATE SET
      access_profile = excluded.access_profile,
      workspace = excluded.workspace,
      display_name = excluded.display_name,
      display_path = excluded.display_path,
      source_path = excluded.source_path,
      size_bytes = excluded.size_bytes,
      media_type = excluded.media_type,
      format = excluded.format,
      sha256 = excluded.sha256,
      version_token = excluded.version_token,
      verification_status = excluded.verification_status,
      updated_at = excluded.updated_at,
      verified_at = excluded.verified_at,
      originating_job_id = excluded.originating_job_id,
      project_id = excluded.project_id`,
    [id, ctx.principal.sub, ctx.config.accessProfile, target.workspace ?? null, displayName, target.display,
      canonical, key, inspection.size, inspection.format.media_type, inspection.format.format, sha,
      inspection.version_token, verification, existing?.registered_at ?? now, now, verifiedAt, jobId, projectId,
      existing?.delivery_status ?? null],
  );
  const record = rowById(ctx, id);
  return view(record, await currentIdentity(ctx, record));
}

export async function getArtifact(ctx: ToolContext, id: string, checkState = true): Promise<ArtifactView> {
  const record = rowById(ctx, id);
  await authorizedTarget(ctx, record, false, false);
  if (!checkState) return view(record, { state: "not_checked", current_size: null, current_version: null, error: null });
  return view(record, await currentIdentity(ctx, record));
}

export async function verifyArtifact(ctx: ToolContext, args: Record<string, unknown>): Promise<ArtifactView> {
  const record = rowById(ctx, args.artifact_id as string);
  const target = await authorizedTarget(ctx, record, true);
  const timeoutMs = (args.timeout_ms as number | undefined) ?? DEFAULT_TIMEOUT_MS;
  const expected = typeof args.expected_sha256 === "string" ? args.expected_sha256.toLowerCase() : undefined;
  const output = await inspectArtifact(ctx, { path: record.display_path, expected_sha256: expected }, {
    workspace: record.workspace ?? undefined,
    computeSha256: true,
    previewBytes: 0,
    maxArchiveEntries: 10,
    maxHashBytes: 1024 * 1024 * 1024,
  }, AbortSignal.timeout(timeoutMs));
  if (output.mismatch) throw new ToolError("Artifact SHA-256 does not match expected_sha256", "checksum_mismatch");
  const inspection = output.inspection;
  await authorizedTarget(ctx, record, true);
  if (pathKey(inspection.absolute_path) !== pathKey(target.absolute) || pathKey(inspection.absolute_path) !== pathKey(record.source_path)) {
    throw new ToolError("Artifact source identity changed during verification", "file_changed");
  }
  if (JSON.stringify(rowById(ctx, record.artifact_id)) !== JSON.stringify(record)) throw new ToolError("Artifact metadata changed during verification; retry", "resource_busy");
  const beforeUpdate = await currentIdentity(ctx, record);
  if (beforeUpdate.current_version !== inspection.version_token) {
    throw new ToolError("Artifact source changed before verification could be recorded; retry", "file_changed");
  }
  const now = Date.now();
  ctx.db.run(
    `UPDATE artifacts SET size_bytes = ?, media_type = ?, format = ?, sha256 = ?, version_token = ?,
      verification_status = 'verified', updated_at = ?, verified_at = ? WHERE artifact_id = ? AND owner_sub = ?`,
    [inspection.size, inspection.format.media_type, inspection.format.format, inspection.verification.sha256,
      inspection.version_token, now, now, record.artifact_id, ctx.principal.sub],
  );
  const updated = rowById(ctx, record.artifact_id);
  const afterUpdate = await currentIdentity(ctx, updated);
  if (afterUpdate.current_version !== inspection.version_token) {
    ctx.db.run(
      "UPDATE artifacts SET verification_status = 'unverified', sha256 = NULL, verified_at = NULL WHERE artifact_id = ? AND owner_sub = ?",
      [record.artifact_id, ctx.principal.sub],
    );
    throw new ToolError("Artifact source changed while verification was being recorded; verification was not accepted", "file_changed");
  }
  return view(updated, afterUpdate);
}

export async function listArtifacts(ctx: ToolContext, args: Record<string, unknown>): Promise<{
  items: ArtifactView[];
  total: number;
  offset: number;
  limit: number;
  has_more: boolean;
  next_offset: number | null;
}> {
  const limit = (args.limit as number | undefined) ?? 50;
  const offset = (args.offset as number | undefined) ?? 0;
  const includeState = args.include_state !== false;
  const rows = ctx.db.query(
    "SELECT * FROM artifacts WHERE owner_sub = ? ORDER BY registered_at DESC, artifact_id ASC LIMIT 5000",
  ).all(ctx.principal.sub);
  const visible: Array<ArtifactRecord | ArtifactView> = [];
  for (const raw of rows) {
    let record: ArtifactRecord;
    try { record = parseRow(raw); } catch (error) {
      // A corrupt row is visible as redacted evidence to its owner only; no source metadata is trusted.
      if (ctx.config.accessProfile === "owner" && (raw as any).access_profile === "owner") visible.push({
        artifact_id: /^art_[a-f0-9]{24}$/.test(String((raw as any).artifact_id)) ? (raw as any).artifact_id : "invalid",
        display_name:"invalid artifact metadata",source_path:"",display_path:"",workspace:null,access_profile:"",
        size_bytes:0,media_type:null,format:null,sha256:null,version_token:"",verification_status:"unverified",
        state:"metadata_error",current_size:null,current_version:null,registered_at:"",updated_at:"",verified_at:null,
        originating_job_id:null,project_id:null,delivery_status:null,delivery_evidence:null,error:errorPayload(error,true)
      });
      continue;
    }
    try { await authorizedTarget(ctx, record, false, false); } catch (error) {
      if (error instanceof ToolError && error.code === "forbidden") continue;
      throw error;
    }
    visible.push(record);
  }
  const total = visible.length;
  const page: ArtifactView[] = [];
  let budget=0;
  for (const record of visible.slice(offset, offset + limit)) {
    let item:ArtifactView;
    if ("state" in record) item=record;
    else {
      const state=includeState?await currentIdentity(ctx,record):{state:"not_checked" as const,current_size:null,current_version:null,error:null};
      await authorizedTarget(ctx,record,false);
      item=view(record,state);
    }
    const bytes=Buffer.byteLength(JSON.stringify(item))+1;
    if (page.length && budget+bytes>48*1024) break;
    page.push(item);budget+=bytes;
  }
  return {
    items: page, total, offset, limit,
    has_more: offset + page.length < total,
    next_offset: offset + page.length < total ? offset + page.length : null,
  };
}

export async function removeArtifact(ctx: ToolContext, args: Record<string, unknown>): Promise<{ removed: boolean; artifact_id: string; file_untouched: true }> {
  if (args.confirm !== true) throw new ToolError("Artifact metadata removal requires confirm: true", "confirmation_required");
  const id = args.artifact_id as string;
  const record = rowById(ctx, id);
  if (record.owner_sub !== ctx.principal.sub) throw new ToolError("Artifact belongs to a different owner", "forbidden");
  await authorizedTarget(ctx, record, false, false);
  const result = ctx.db.run("DELETE FROM artifacts WHERE artifact_id = ? AND owner_sub = ?", [id, ctx.principal.sub]);
  return { removed: result.changes > 0, artifact_id: id, file_untouched: true };
}

function renderList(list: Awaited<ReturnType<typeof listArtifacts>>): string {
  const header = `artifacts: ${list.items.length}/${list.total} (offset ${list.offset}${list.has_more ? `; next ${list.next_offset}` : ""})`;
  return [header, ...list.items.map(artifactText)].join("\n");
}

export const artifactRegisterTool: ToolDef = {
  name: "artifact_register",
  title: "Register artifact metadata",
  description: "Register metadata for an existing regular file. Never copies, moves or modifies the file. Set verify=true to stream SHA-256 at registration.",
  scope: "write",
  readOnly: false,
  schema: {
    workspace: z.string().optional(),
    cwd: z.string().max(4096).optional(),
    path: z.string().min(1).max(4096),
    name: z.string().min(1).max(200).optional(),
    verify: z.boolean().default(false),
    originating_job_id: z.string().min(1).max(100).optional(),
    project_id: z.string().min(1).max(100).optional(),
    timeout_ms: z.number().int().min(1000).max(MAX_TIMEOUT_MS).default(DEFAULT_TIMEOUT_MS),
  },
  async handler(args, ctx) {
    const artifact = await registerArtifact(ctx, args);
    return ok({ artifact }, artifactText(artifact));
  },
};

export const artifactGetTool: ToolDef = {
  name: "artifact_get",
  title: "Get artifact metadata",
  description: "Retrieve one artifact record after revalidating owner and path authorization. Reports stale, changed, missing or invalid state.",
  scope: "read",
  readOnly: true,
  schema: {
    artifact_id: z.string().min(1).max(100),
    include_state: z.boolean().default(true),
  },
  async handler(args, ctx) {
    const artifact = await getArtifact(ctx, args.artifact_id as string, args.include_state as boolean);
    return ok({ artifact }, artifactText(artifact));
  },
};

export const artifactListTool: ToolDef = {
  name: "artifact_list",
  title: "List artifact metadata",
  description: "List registered artifact metadata with stable offset pagination. State checks are metadata-only, not content hashes.",
  scope: "read",
  readOnly: true,
  schema: {
    limit: z.number().int().min(1).max(100).default(50),
    offset: z.number().int().min(0).max(1_000_000).default(0),
    include_state: z.boolean().default(true),
  },
  async handler(args, ctx) {
    const list = await listArtifacts(ctx, args);
    return ok(list, renderList(list));
  },
};

export const artifactVerifyTool: ToolDef = {
  name: "artifact_verify",
  title: "Verify artifact integrity",
  description: "Stream SHA-256 for a registered artifact and update its verification state. Optionally compare with expected_sha256.",
  scope: "write",
  readOnly: false,
  schema: {
    artifact_id: z.string().min(1).max(100),
    expected_sha256: z.string().regex(/^[a-fA-F0-9]{64}$/).optional(),
    timeout_ms: z.number().int().min(1000).max(MAX_TIMEOUT_MS).default(DEFAULT_TIMEOUT_MS),
  },
  async handler(args, ctx) {
    const artifact = await verifyArtifact(ctx, args);
    return ok({ artifact }, artifactText(artifact));
  },
};

export const artifactRemoveTool: ToolDef = {
  name: "artifact_remove",
  title: "Remove artifact metadata",
  description: "Remove only the registered metadata record. The underlying file is never deleted.",
  scope: "write",
  readOnly: false,
  destructive: true,
  schema: {
    artifact_id: z.string().min(1).max(100),
    confirm: z.literal(true),
  },
  async handler(args, ctx) {
    const result = await removeArtifact(ctx, args);
    return ok(result, `${result.artifact_id} metadata removed; file untouched`);
  },
};

export const artifactTools: ToolDef[] = [
  artifactRegisterTool,
  artifactGetTool,
  artifactListTool,
  artifactVerifyTool,
  artifactRemoveTool,
];
