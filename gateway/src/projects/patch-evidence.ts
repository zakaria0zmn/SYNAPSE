// Private project handoff primitive. This proves the identity of registered
// bytes, not authorship or correctness; no patch interpretation or execution.
import { createHash } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { relative, sep } from "node:path";
import { getArtifact, assertArtifactReference } from "../artifacts/manifest.ts";
import { inspectArtifact } from "../artifacts/inspect.ts";
import { fileVersionToken } from "../tools/binary.ts";
import type { ToolContext } from "../tools/types.ts";
import { requireAuthorizedProject, relativeProjectPath } from "./registry.ts";

function reject(): never { throw new Error("project_evidence_changed"); }

// The adapter must separately recheck live authorization at the commit boundary.
export async function pinProjectArtifact(ctx: ToolContext, projectId: string, id: string, sha256: string) {
  if (!ctx.principal.scopes.includes("bridge.read") || !/^[0-9a-f]{64}$/.test(sha256)) reject();
  const project = requireAuthorizedProject(ctx, projectId);
  const root = lstatSync(project.root, { bigint: true });
  const workspace = project.workspace && ctx.config.workspaces[project.workspace]?.path;
  if (ctx.config.accessProfile !== "workspace" || !workspace ||
      realpathSync.native(workspace) !== workspace) reject();
  const record = await getArtifact(ctx, id);
  const path = record.source_path;
  if (!root.isDirectory() || !root.ino || project.accessProfile !== ctx.config.accessProfile ||
      record.project_id !== projectId || record.workspace !== project.workspace ||
      relative(workspace, path).split(sep).join("/") !== record.display_path ||
      !relativeProjectPath(project, path) || record.state !== "verified" ||
      record.sha256 !== sha256 || !record.size_bytes || record.size_bytes > 1024 * 1024) reject();

  // Rehash rather than inheriting the registration's historical success.
  const { inspection } = await inspectArtifact(ctx, { path: record.display_path, expected_sha256: sha256 }, {
    workspace: record.workspace ?? undefined, computeSha256: true, previewBytes: 0,
    maxHashBytes: 1024 * 1024, maxArchiveEntries: 1,
  }, AbortSignal.timeout(5000));
  if (inspection.absolute_path !== path || inspection.version_token !== record.version_token ||
      inspection.verification.sha256 !== sha256 || inspection.verification.expected_sha256_match !== true) reject();

  // Revalidate synchronously in the same transaction as the receipt. No stale
  // alias, moved registration or substituted path may inherit a proof.
  function assertCurrent() {
    const current = requireAuthorizedProject(ctx, projectId);
    if (!current.workspace || ctx.config.workspaces[current.workspace]?.path !== workspace ||
        !workspace || realpathSync.native(workspace) !== workspace || current.rootKey !== project.rootKey ||
        current.root !== project.root || current.createdAt !== project.createdAt ||
        current.accessProfile !== project.accessProfile || current.workspace !== project.workspace ||
        ctx.config.accessProfile !== project.accessProfile) reject();
    assertArtifactReference(ctx, id, path);
    const live = lstatSync(project.root, { bigint: true });
    const file = lstatSync(path, { bigint: true });
    if (!live.isDirectory() || live.dev !== root.dev || live.ino !== root.ino ||
        !file.isFile() || file.nlink !== 1n || realpathSync.native(path) !== path ||
        fileVersionToken(file) !== record.version_token) reject();
    const row = ctx.db.query(`SELECT 1 FROM main.artifacts WHERE artifact_id=? AND owner_sub=?
      AND project_id=? AND workspace IS ? AND source_path=? AND version_token=?
      AND access_profile=? AND display_path=? AND size_bytes=? AND sha256=? AND verification_status='verified'`).get(
      id, ctx.principal.sub, projectId, project.workspace, path, record.version_token,
      record.access_profile, record.display_path, record.size_bytes, sha256);
    if (!row || file.size !== BigInt(record.size_bytes)) reject();
    return file;
  }
  const file = assertCurrent();
  const retained = Object.freeze({ root: project.root, rootDev: root.dev, rootIno: root.ino,
    path, dev: file.dev, ino: file.ino, size: file.size, sha256 });
  const pin = createHash("sha256").update(JSON.stringify([
    projectId, project.createdAt, project.rootKey, project.accessProfile, project.workspace,
    String(root.dev), String(root.ino), id, path, record.version_token, sha256,
  ])).digest("hex");
  return Object.freeze({ pin, assertCurrent, retained });
}
