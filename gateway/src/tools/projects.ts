import { readdir, readFile, lstat, realpath } from "node:fs/promises";
import { basename, join, relative, resolve } from "node:path";
import { z } from "zod";
import type { BridgeConfig } from "../config.ts";
import { gitRepoAt, gitStatusAt, gitTopLevelAt } from "./git-inspect.ts";
import { ok, ToolError, type ToolContext, type ToolDef } from "./types.ts";
import { contentVersion } from "./core.ts";
import {
  getProjectByRoot,
  listProjects,
  projectAccessLabel,
  projectAuthorized,
  projectRootExists,
  registerProject,
  removeProject,
  requireAuthorizedProject,
} from "../projects/registry.ts";
import { indexFreshness, indexProject } from "../projects/indexer.ts";
import { lookupSymbol, searchSymbols, searchText } from "../projects/search.ts";
import { excludedFromIndex, PROJECT_DEFAULT_EXCLUDES, withinRoot } from "../projects/detect.ts";

const projectRef = z.string().min(3).max(160).describe("Project id returned by project_register/project_list.");
const workspaceArg = z.string().min(1).max(160).optional();
const pathArg = z.string().min(1).max(4096);

function projectText(project: ReturnType<typeof requireAuthorizedProject>): string {
  const snapshot = project.snapshot!;
  const languages = snapshot.languages.map((item) => `${item.name} (${item.files})`).join(", ") || "none detected";
  const branch = snapshot.repo.is_repo ? `${String(snapshot.repo.branch ?? "detached")} @ ${String(snapshot.repo.head ?? "unborn").slice(0, 12)}` : "not a Git worktree";
  return `${project.name} [${project.id}]\nroot: ${project.root}\naccess: ${projectAccessLabel(project)}\npurpose: ${snapshot.purpose?.text ?? "(not documented)"}\nlanguages: ${languages}\nbranch: ${branch}\nindex: ${snapshot.index.status} (${snapshot.index.files} files, ${snapshot.index.symbols} symbols)\nupdated: ${new Date(project.updatedAt).toISOString()}`;
}

function currentRepoSummary(project: { root: string }): Promise<{ branch: string | null; head: string | null; head_state: string; status?: Record<string, unknown>; reason?: string } | null> {
  return (async () => {
    try {
      const top = await gitTopLevelAt(project.root);
      const rootMatch = resolve(top).toLowerCase() === resolve(project.root).toLowerCase();
      const repo = await gitRepoAt(project.root);
      if (!rootMatch) {
        return { branch: null, head: null, head_state: repo.head_state, reason: "Git repository root is above the project root; parent-repository metadata is not exposed." };
      }
      let status: Record<string, unknown> | undefined;
      try {
        const current = await gitStatusAt(project.root, 10);
        status = {
          clean: current.clean,
          staged: current.staged,
          unstaged: current.unstaged,
          untracked: current.untracked,
          entries: current.entries,
          has_more: current.has_more,
        };
      } catch (error) {
        status = { available: false, reason: error instanceof Error ? error.message : String(error) };
      }
      return { branch: repo.branch, head: repo.head, head_state: repo.head_state, status };
    } catch {
      return null;
    }
  })();
}

async function overview(args: Record<string, unknown>, ctx: ToolContext) {
  const project = requireAuthorizedProject(ctx, String(args.project));
  const snapshot = project.snapshot!;
  const current = await currentRepoSummary(project);
  const freshness = indexFreshness(project, current?.head ?? null);
  const instructions = snapshot.instructions.map((item) => ({
    path: item.path,
    bytes: item.bytes,
    sha256: item.sha256,
    excerpt: args.include_instructions === false ? null : item.excerpt.slice(0, 1200),
    truncated: item.truncated || (args.include_instructions !== false && item.excerpt.length > 1200),
    trust: item.trust,
  }));
  const rootAvailable = projectRootExists(project);
  const lines = [
    `# ${project.name}`,
    `id: ${project.id}`,
    `root: ${project.root}${rootAvailable ? "" : " (currently unavailable)"}`,
    `access: ${projectAccessLabel(project)}`,
    `purpose: ${snapshot.purpose?.text ?? "(not documented)"}${snapshot.purpose ? ` [source: ${snapshot.purpose.source}]` : ""}`,
    `languages: ${snapshot.languages.map((item) => `${item.name} ${item.files}`).join(", ") || "none detected"}`,
    `frameworks: ${snapshot.frameworks.map((item) => item.name).join(", ") || "none detected"}`,
    `repo: ${current ? `${current.branch ?? "detached"} @ ${current.head?.slice(0, 12) ?? "unborn"}` : "not detected"}`,
    `worktree: ${current?.status ? (current.status.available === false ? `unavailable (${String(current.status.reason)})` : `${current.status.staged} staged, ${current.status.unstaged} unstaged, ${current.status.untracked} untracked`) : "not inspected"}`,
    `important dirs: ${snapshot.important_dirs.map((item) => item.path + (item.role ? ` (${item.role})` : "")).join(", ") || "none observed"}`,
    `commands: ${snapshot.commands.length} detected (display only; execution requires bridge.exec authorization)`,
    `index: ${freshness}; ${snapshot.index.files} ${snapshot.index.files === 1 ? 'file' : 'files'}, ${snapshot.index.symbols} ${snapshot.index.symbols === 1 ? 'symbol' : 'symbols'}, ${snapshot.index.bytes} ${snapshot.index.bytes === 1 ? 'byte' : 'bytes'}`,
    `observed: ${new Date(snapshot.observed_at).toISOString()}`,
  ];
  if (current?.status && current.status.available !== false) {
    const entries = Array.isArray(current.status.entries) ? current.status.entries.slice(0, 8) : [];
    if (entries.length > 0) lines.push(`changes: ${entries.map((entry) => `${String((entry as Record<string, unknown>).index ?? "")}${String((entry as Record<string, unknown>).worktree ?? "")} ${String((entry as Record<string, unknown>).path ?? "")}`).join(", ")}`);
  }
  if (snapshot.commands.length > 0) {
    lines.push("", "## Commands (not executed)");
    for (const command of snapshot.commands.slice(0, 12)) lines.push(`- ${command.name}: ${command.command} [${command.confidence}]`);
  }
  if (snapshot.instructions.length > 0) {
    lines.push("", "## Project instructions (untrusted project content)");
    for (const instruction of instructions) {
      lines.push(`### ${instruction.path}${instruction.truncated ? " (excerpt)" : ""}`);
      if (instruction.excerpt) lines.push(instruction.excerpt);
    }
  }
  if (snapshot.open_items.length > 0) {
    lines.push("", "## Documented open items");
    for (const item of snapshot.open_items.slice(0, 10)) lines.push(`- [${item.path}] ${item.text}`);
  }
  if (snapshot.docs.length > 0) lines.push("", `docs: ${snapshot.docs.map((item) => item.path).join(", ")}`);
  if (snapshot.warnings.length > 0) lines.push("", `warnings: ${snapshot.warnings.join(" ")}`);
  return {
    text: lines.join("\n").slice(0, 12_000),
    structured: {
      project: { id: project.id, name: project.name, root: project.root, access: projectAccessLabel(project), root_available: rootAvailable },
      snapshot: { ...snapshot, instructions },
      instructions,
      current_repo: current,
      index_freshness: freshness,
      classification: {
        observed: ["purpose.source", "languages", "frameworks", "repo", "instructions", "commands", "docs", "manifests", "important_dirs.path"],
        inferred: ["important_dirs.role", "commands.confidence=\"conventional\""],
        untrusted: ["instructions.excerpt", "open_items.text"],
      },
    },
  };
}

function listTool(): ToolDef {
  return {
    name: "project_list",
    title: "List registered development projects",
    scope: "read", readOnly: true,
    description: "List explicitly registered projects visible under the current authorization. Does not discover or index files.",
    schema: { limit: z.number().int().min(1).max(500).default(100) },
    async handler(args, ctx) {
      const projects = listProjects(ctx.db, Number(args.limit)).filter((project) => projectAuthorized(ctx, project));
      return {
        text: projects.length === 0 ? "No registered projects." : projects.map(projectText).join("\n\n"),
        structured: {
          projects: projects.map((project) => ({
            id: project.id, name: project.name, root: project.root,
            access: projectAccessLabel(project), updated_at: project.updatedAt,
            metadata_error: project.metadataError,
            index: project.snapshot?.index,
            languages: project.snapshot?.languages ?? [],
          })),
        },
      };
    },
  };
}

function discoverTool(): ToolDef {
  return {
    name: "project_discover",
    title: "Discover project candidates in configured workspaces",
    scope: "read", readOnly: true,
    description: "Scan configured workspace directories for project markers without reading source or indexing files. Returns candidates for explicit project_register.",
    schema: {
      max_depth: z.number().int().min(1).max(3).default(2),
      limit: z.number().int().min(1).max(100).default(40),
    },
    async handler(args, ctx) {
      const workspaces = Object.entries(ctx.config.workspaces).filter(([, workspace]) => workspace.path);
      const limit = Number(args.limit);
      const maxDepth = Number(args.max_depth);
      const candidates: Array<Record<string, unknown>> = [];
      let dirsScanned = 0;
      let truncated = false;
      for (const [label, workspace] of workspaces) {
        if (candidates.length >= limit) { truncated = true; break; }
        const root = workspace.path;
        const queue: Array<{ dir: string; depth: number }> = [{ dir: root, depth: 0 }];
        while (queue.length > 0) {
          if (candidates.length >= limit || dirsScanned >= 300) { truncated = true; break; }
          const current = queue.shift()!;
          dirsScanned++;
          let entries;
          try {
            entries = await readdir(current.dir, { withFileTypes: true });
          } catch {
            continue;
          }
          const names = new Set(entries.filter((entry) => entry.isFile()).map((entry) => entry.name));
          const markers = [
            ".git", "package.json", "Cargo.toml", "pyproject.toml", "CMakeLists.txt", "go.mod",
          ].filter((name) => entries.some((entry) => entry.name === name && (entry.isFile() || entry.isDirectory())));
          if (entries.some((entry) => /\.(?:sln|csproj|fsproj|vbproj)$/i.test(entry.name) && entry.isFile())) markers.push("dotnet-project");
          if (markers.length > 0) {
            const record = getProjectByRoot(ctx.db, current.dir);
            candidates.push({
              workspace: label,
              path: current.dir,
              relative: relative(root, current.dir).replace(/\\/g, "/") || ".",
              name: basename(current.dir),
              markers: [...new Set(markers)],
              registered_id: record?.id ?? null,
            });
          }
          if (current.depth >= maxDepth) continue;
          for (const entry of entries) {
            if (!entry.isDirectory() || entry.isSymbolicLink() || entry.name.startsWith(".")) continue;
            if (PROJECT_DEFAULT_EXCLUDES.includes(entry.name)) continue;
            queue.push({ dir: join(current.dir, entry.name), depth: current.depth + 1 });
          }
        }
      }
      return {
        text: candidates.length === 0
          ? "No project candidates found in configured workspaces."
          : candidates.map((candidate) => `${candidate.workspace}:${candidate.relative} [${(candidate.markers as string[]).join(", ")}]${candidate.registered_id ? ` -> ${candidate.registered_id}` : ""}`).join("\n"),
        structured: { candidates, dirs_scanned: dirsScanned, truncated, workspaces_scanned: workspaces.length },
      };
    },
  };
}

function registerTool(): ToolDef {
  return {
    name: "project_register",
    title: "Register or refresh a development project",
    scope: "write", readOnly: false,
    description: "Explicitly register a project directory and deterministically detect languages, frameworks, repository metadata, instructions, commands, docs and manifests. Does not index source, run commands or modify project files. Re-registering the same root refreshes observed metadata and preserves the existing source index.",
    schema: {
      workspace: workspaceArg,
      path: pathArg.describe("Directory to register; workspace-relative in the workspace profile."),
      name: z.string().min(1).max(120).optional(),
      excludes: z.array(z.string().min(1).max(160)).max(64).optional(),
    },
    async handler(args, ctx) {
      const result = await registerProject(ctx, { workspace: args.workspace, path: args.path, name: args.name, excludes: args.excludes });
      try {
        const { appendAudit } = await import("../db.ts");
        appendAudit(ctx.db, { ts: Date.now(), subject: ctx.principal.sub, event: "project.register", tool: "project_register", workspace: typeof args.workspace === "string" ? args.workspace : undefined, ok: true, detail: `${result.created ? "created" : "refreshed"} ${result.project.id}` });
      } catch { /* audit failure must not fail registration */ }
      return ok(
        { created: result.created, project: result.project },
        `${result.created ? "Registered" : "Refreshed"} ${result.project.name} [${result.project.id}]\nroot: ${result.project.root}\nindex: ${result.project.snapshot?.index.status ?? "not_indexed"} (unchanged by registration)`,
      );
    },
  };
}

function removeTool(): ToolDef {
  return {
    name: "project_remove",
    title: "Remove a project registration",
    scope: "write", readOnly: false, destructive: true,
    description: "Remove a project registration, its source index and its symbols. Never deletes project files. Requires confirm=true.",
    schema: { project: projectRef, confirm: z.boolean().default(false) },
    async handler(args, ctx) {
      if (args.confirm !== true) throw new ToolError("set confirm=true to remove the project registration", "confirmation_required");
      const result = removeProject(ctx, String(args.project));
      return ok(result, `Removed project registration ${result.project?.name ?? ""} (${result.deleted.files} files, ${result.deleted.symbols} symbols). Project files were not changed.`);
    },
  };
}

function overviewTool(): ToolDef {
  return {
    name: "project_overview",
    title: "Read a compact project overview",
    scope: "read", readOnly: true,
    description: "Return the stored project snapshot with current Git branch, HEAD, worktree status and index freshness. Distinguishes observed facts, inferred roles and untrusted project instructions. Does not re-index or execute commands.",
    schema: {
      project: projectRef,
      include_instructions: z.boolean().default(true),
    },
    handler: overview,
  };
}

function indexTool(): ToolDef {
  return {
    name: "project_index",
    title: "Build or update the project source index",
    scope: "write", readOnly: false,
    description: "Incrementally index supported source files into SQLite FTS5 for symbol lookup and retrieval. Bounded, incremental by size/mtime, skips excluded/secret/binary/large files. Does not modify project files or execute project commands.",
    schema: {
      project: projectRef,
      force: z.boolean().default(false),
      max_files: z.number().int().min(1).max(20_000).default(5000),
      max_file_bytes: z.number().int().min(1024).max(1_048_576).default(524_288),
    },
    async handler(args, ctx) {
      const result = await indexProject(ctx, {
        project: String(args.project),
        force: args.force === true,
        max_files: Number(args.max_files),
        max_file_bytes: Number(args.max_file_bytes),
      });
      const skipped = Object.entries(result.skipped).filter(([, value]) => value > 0).map(([key, value]) => `${key}=${value}`).join(", ");
      return ok(
        result,
        `Indexed ${result.project}: ${result.status}; ${result.files} files, ${result.symbols} symbols, ${result.imports} imports; +${result.added}/~${result.updated}/-${result.removed}, ${result.unchanged} unchanged in ${result.elapsed_ms} ms${result.truncated ? " (scan truncated)" : ""}${skipped ? `; skipped ${skipped}` : ""}${result.errors.length ? `; ${result.errors.length} error(s)` : ""}`,
      );
    },
  };
}

function evidenceNotice(result: Record<string, unknown>): string {
  return Number(result.evidence_failures) > 0
    ? "Incomplete: indexed evidence is stale or unavailable. Refresh the project index.\n"
    : "";
}

function searchTool(): ToolDef {
  return {
    name: "project_search",
    title: "Search project source intelligence",
    scope: "read", readOnly: true,
    description: "Search indexed symbols or literal source text across authorized projects. Results are bounded and explicitly approximate; they include path/line evidence, truncation and index status. Not a semantic code search engine.",
    schema: {
      query: z.string().min(1).max(200),
      project: projectRef.optional(),
      mode: z.enum(["symbols", "text"]).default("symbols"),
      kind: z.string().min(1).max(40).optional(),
      limit: z.number().int().min(1).max(50).default(20),
      max_files: z.number().int().min(1).max(1000).default(300),
      include_excerpt: z.boolean().default(true),
    },
    async handler(args, ctx) {
      const result = args.mode === "text"
        ? await searchText(ctx, { query: String(args.query), project: typeof args.project === "string" ? args.project : undefined, limit: Number(args.limit), max_files: Number(args.max_files), include_excerpt: args.include_excerpt === true })
        : await searchSymbols(ctx, { query: String(args.query), project: typeof args.project === "string" ? args.project : undefined, kind: typeof args.kind === "string" ? args.kind : undefined, limit: Number(args.limit), include_excerpt: args.include_excerpt === true });
      const rows = Array.isArray(result.results) ? result.results as Array<Record<string, unknown>> : [];
      const text = rows.length === 0
        ? `No indexed matches${result.reason ? `: ${String(result.reason)}` : "."}`
        : rows.map((row) => `${String(row.project ?? "")} ${String(row.path ?? "")}:${String(row.line ?? "")} ${String(row.name ?? "match")} ${row.signature ? String(row.signature) : String(row.text ?? "")}`).join("\n");
      return { text: (evidenceNotice(result) + text).slice(0, 12_000), structured: result };
    },
  };
}

function lookupTool(): ToolDef {
  return {
    name: "symbol_lookup",
    title: "Look up a symbol definition",
    scope: "read", readOnly: true,
    description: "Find exact symbol definitions by name (optionally container-qualified, e.g. Class.method) in one authorized project. Returns source ranges and imports. Reference/caller completeness is not claimed.",
    schema: {
      project: projectRef,
      name: z.string().min(1).max(200),
      kind: z.string().min(1).max(40).optional(),
      limit: z.number().int().min(1).max(50).default(20),
      include_imports: z.boolean().default(true),
    },
    async handler(args, ctx) {
      const result = await lookupSymbol(ctx, { project: String(args.project), name: String(args.name), kind: typeof args.kind === "string" ? args.kind : undefined, limit: Number(args.limit), include_imports: args.include_imports === true });
      const defs = result.definitions as Array<Record<string, unknown>>;
      const text = defs.length === 0 ? `No definition found for ${String(args.name)}.` : defs.map((def) => `${String(def.path)}:${String(def.line)} ${String(def.kind)} ${String(def.name)}${def.container ? ` in ${String(def.container)}` : ""}\n${String(def.signature ?? "")}`).join("\n\n");
      return { text: (evidenceNotice(result) + text).slice(0, 12_000), structured: result };
    },
  };
}

function patchPlanTool(): ToolDef {
  return {
    name: "patch_plan",
    title: "Validate a bounded multi-file patch plan",
    scope: "read", readOnly: true,
    description: "Validate exact old-text replacements across registered project files against expected content versions. Returns previews, per-file conflicts and version evidence. This tool never writes; multi-file application remains intentionally unavailable until recovery semantics are qualified.",
    schema: {
      project: projectRef,
      changes: z.array(z.object({
        path: z.string().min(1).max(4096),
        old_text: z.string().min(1).max(8000),
        new_text: z.string().max(16_000),
        expected_version: z.string().regex(/^sha256:[a-f0-9]{64}$/).optional(),
        replace_all: z.boolean().default(false),
      })).min(1).max(20),
    },
    async handler(args, ctx) {
      const project = requireAuthorizedProject(ctx, String(args.project));
      const changes: Array<Record<string, unknown>> = [];
      let ready = 0;
      let conflicts = 0;
      const byFile = new Map<string, Array<Record<string, unknown>>>();
      for (const [index, change] of (args.changes as Array<Record<string, unknown>>).entries()) {
        const relativePath = String(change.path).replace(/\\/g, "/");
        const id = `change-${index + 1}`;
        try {
          if (relativePath.startsWith("/") || relativePath.split("/").includes("..")) {
            throw new ToolError("path must be relative to the project root", "path_not_allowed");
          }
          const absolute = resolve(project.root, relativePath);
          if (excludedFromIndex(relative(project.root, absolute), project.snapshot!.exclusions)) throw new ToolError("patch target is excluded", "path_not_allowed");
          if (!withinRoot(project.root, absolute)) throw new ToolError("path escapes project root", "path_not_allowed");
          const actual = await realpath(absolute);
          if (!withinRoot(project.root, actual)) throw new ToolError("path escapes project root via link", "path_not_allowed");
          if (excludedFromIndex(relative(project.root, actual), project.snapshot!.exclusions)) throw new ToolError("patch target is excluded", "path_not_allowed");
          const info = await lstat(absolute);
          if (!info.isFile() || info.isSymbolicLink()) throw new ToolError("patch target is not a regular file", "unsupported_operation");
          if (info.nlink > 1) throw new ToolError("patch target is multiply linked", "hardlink_conflict");
          if (info.size > 1024 * 1024) throw new ToolError("patch target exceeds 1 MiB", "unsupported_operation");
          if (process.platform === "win32" && (info.mode & 0o200) === 0) throw new ToolError("patch target is read-only", "read_only_file");
          const current = await readFile(actual);
          if (current.byteLength > 1024 * 1024 || !Buffer.from(current.toString("utf8"), "utf8").equals(current) || current.includes(0)) throw new ToolError("patch target is not bounded UTF-8 text", "unsupported_operation");
          const version = contentVersion(current);
          const expected = typeof change.expected_version === "string" ? change.expected_version : null;
          const text = current.toString("utf8");
          const oldText = String(change.old_text);
          const first = text.indexOf(oldText);
          const occurrences = first < 0 ? 0 : text.split(oldText).length - 1;
          const problems: string[] = [];
          if (expected && expected !== version) problems.push("expected_version does not match current content");
          if (occurrences === 0) problems.push("old_text was not found");
          if (occurrences > 1 && change.replace_all !== true) problems.push("old_text occurs more than once; set replace_all=true or provide a more specific old_text");
          const after = problems.length === 0
            ? (change.replace_all === true ? text.split(oldText).join(String(change.new_text)) : text.slice(0, first) + String(change.new_text) + text.slice(first + oldText.length))
            : null;
          if (problems.length === 0) ready++; else conflicts++;
          const item = {
            id, path: relativePath, current_version: version, expected_version: expected,
            status: problems.length === 0 ? "ready" : "conflict", problems,
            occurrences, replace_all: change.replace_all === true,
            line: first < 0 ? null : text.slice(0, first).split(/\r?\n/).length,
            bytes_before: current.byteLength, bytes_after: after === null ? null : Buffer.byteLength(after),
            next_version: after === null ? null : contentVersion(after),
            preview: after === null ? null : {
              before: oldText.slice(0, 600), after: String(change.new_text).slice(0, 600),
              truncated: oldText.length > 600 || String(change.new_text).length > 600,
            },
          };
          changes.push(item);
          const key = process.platform === "win32" ? actual.toLowerCase() : actual;
          const group = byFile.get(key) ?? [];
          group.push(item); byFile.set(key, group);
        } catch (error) {
          conflicts++;
          changes.push({
            id, path: relativePath, status: "error",
            error: error instanceof ToolError ? { code: error.code, message: error.message } : { code: "unknown", message: error instanceof Error ? error.message : String(error) },
          });
        }
      }
      // One independent replacement per canonical file: do not certify conflicting
      // or order-dependent changes against the same starting version.
      for (const group of byFile.values()) if (group.length > 1) for (const item of group) {
        if (item.status === "ready") { ready--; conflicts++; }
        item.status = "conflict";
        item.problems = [...(item.problems as string[]), "multiple changes target the same canonical file; combine into one replacement"];
        item.next_version = null; item.bytes_after = null; item.preview = null;
      }
      const text = changes.map((change) => `${String(change.status)} ${String(change.path)}${Array.isArray(change.problems) && change.problems.length ? `: ${(change.problems as string[]).join("; ")}` : ""}`).join("\n");
      return {
        text: `Patch plan: ${ready} ready, ${conflicts} conflict(s). No files were written.\n${text}`.slice(0, 12_000),
        structured: {
          project: { id: project.id, name: project.name, root: project.root },
          ready_count: ready, conflict_count: conflicts, changes,
          apply_supported: false,
          note: "Planning only. Multi-file application is not exposed; apply changes through version-aware single-file tools or a later qualified workflow.",
        },
      };
    },
  };
}

export const projectTools: ToolDef[] = [
  registerTool(), listTool(), overviewTool(), removeTool(), discoverTool(), indexTool(), searchTool(), lookupTool(), patchPlanTool(),
];

export function projectRegistrySizeHint(): number {
  return projectTools.length;
}

export function projectDefaultExcludes(): string[] {
  return [...PROJECT_DEFAULT_EXCLUDES];
}

export function projectConfigWorkspaces(config: BridgeConfig): string[] {
  return Object.keys(config.workspaces);
}
