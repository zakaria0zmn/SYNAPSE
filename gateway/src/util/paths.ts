import { lstatSync, readlinkSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

/**
 * Path failures carry a machine-readable code so tools can report structured
 * errors. `path_not_allowed` covers the workspace containment rules;
 * `unsupported_operation` covers forms the gateway refuses to guess at.
 */
export class PathError extends Error {
  constructor(
    message: string,
    readonly code = "path_not_allowed",
  ) {
    super(message);
    this.name = "PathError";
  }
}

export type AccessMode = "workspace" | "owner";

export function within(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === "" || (rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel));
}

/**
 * Realpath of the nearest existing ancestor, preserving the not-yet-existing tail.
 * This keeps containment checks meaningful before the file or directory exists.
 */
function nearestExisting(target: string): { real: string; remainder: string } {
  let cur = target;
  for (let i = 0; i < 64; i++) {
    try {
      return { real: realpathSync.native(cur), remainder: relative(cur, target) };
    } catch {
      const parent = dirname(cur);
      if (parent === cur) return { real: cur, remainder: relative(cur, target) };
      cur = parent;
    }
  }
  return { real: cur, remainder: relative(cur, target) };
}

function assertNoSymlinkEscape(rootReal: string, path: string, rawRel: string): void {
  let stat;
  try {
    stat = lstatSync(path);
  } catch {
    return; // target does not exist yet
  }
  if (!stat.isSymbolicLink()) return;
  try {
    const resolved = realpathSync.native(path);
    if (!within(rootReal, resolved)) {
      throw new PathError(`path escapes workspace via link: ${rawRel}`);
    }
  } catch (error) {
    if (error instanceof PathError) throw error;
    // Dangling symlink: resolve link target relative to its parent and reject if outside rootReal.
    try {
      const linkTarget = readlinkSync(path);
      const resolved = resolve(dirname(path), linkTarget);
      if (!within(rootReal, resolved)) {
        throw new PathError(`path escapes workspace via link: ${rawRel}`);
      }
    } catch (inner) {
      if (inner instanceof PathError) throw inner;
      throw new PathError(`path escapes workspace via link: ${rawRel}`);
    }
  }
}

/** Shared syntactic checks: no NUL bytes, absolute, drive-relative or UNC input. */
function assertRelativeInput(p: string): void {
  if (p.includes("\0")) throw new PathError("path contains a NUL byte");
  if (isAbsolute(p) || /^[a-zA-Z]:/.test(p) || p.startsWith("\\\\")) {
    throw new PathError("absolute paths are not allowed; use a path relative to the workspace");
  }
}

/**
 * Resolve a user-supplied relative path inside a workspace root.
 * Rejects absolute paths, drive letters, NUL bytes, and traversal/symlink escapes.
 */
export function resolveInWorkspace(
  root: string,
  rel: unknown,
  opts: { mustExist?: boolean; allowLeafLink?: boolean } = {},
): string {
  const p: string = typeof rel === "string" && rel.length > 0 ? rel : ".";
  assertRelativeInput(p);
  const rootReal = nearestExisting(resolve(root)).real;
  const target = resolve(rootReal, p);
  if (!within(rootReal, target)) {
    throw new PathError(`path escapes workspace: ${p}`);
  }
  if (opts.mustExist) {
    const real = realpathSync.native(target);
    if (!within(rootReal, real)) throw new PathError(`path escapes workspace via link: ${p}`);
    return real;
  }
  // For writes, verify the existing ancestor chain and any existing leaf symlink stay inside rootReal.
  const parent = nearestExisting(dirname(target));
  const final = join(parent.real, parent.remainder, basename(target));
  if (!within(rootReal, final)) {
    throw new PathError(`path escapes workspace via parent link: ${p}`);
  }
  // Link-aware operations (delete/rename) act on the directory entry itself, so
  // an existing leaf link is safe even when its target sits outside the jail.
  if (!opts.allowLeafLink) assertNoSymlinkEscape(rootReal, final, p);
  return final;
}

export function displayPath(root: string, abs: string): string {
  const rel = relative(root, abs);
  return rel === "" ? "." : rel.split(sep).join("/");
}

function asPathString(input: unknown): string {
  return typeof input === "string" && input.length > 0 ? input : ".";
}

/** `C:foo` style drive-relative paths have no deterministic meaning here. */
function isDriveRelative(p: string): boolean {
  return /^[a-zA-Z]:(?![\\/])/.test(p);
}

/**
 * Owner-profile resolution: absolute paths (drive-qualified, UNC and `\\?\`
 * extended-length forms) are honoured, relative paths resolve against `base`.
 * Existing ancestors and reparse points are canonicalised; there is no
 * containment check and no artificial path-length limit.
 *
 * When `mustExist` is false the leaf name is preserved so writes, renames and
 * deletes through links keep normal OS semantics.
 */
export function resolveOwnerPath(
  input: unknown,
  opts: { base?: string; mustExist?: boolean } = {},
): string {
  const raw = asPathString(input);
  if (raw.includes("\0")) throw new PathError("path contains a NUL byte");
  if (isDriveRelative(raw)) {
    throw new PathError(
      `drive-relative path is not supported: ${raw} (use a full path such as ${raw[0]}:\\...)`,
      "unsupported_operation",
    );
  }
  const base = opts.base && opts.base.length > 0 ? opts.base : process.cwd();
  const abs = isAbsolute(raw) ? resolve(raw) : resolve(base, raw);
  if (opts.mustExist) {
    // Throws ENOENT/EACCES, which tools normalise into structured errors.
    return realpathSync.native(abs);
  }
  const parent = nearestExisting(dirname(abs));
  return join(parent.real, parent.remainder, basename(abs));
}

/** Canonicalise when the path exists; otherwise return the resolved form. */
export function canonicalizeExisting(p: string): string {
  try {
    return realpathSync.native(p);
  } catch {
    return p;
  }
}

export interface ToolPathOptions {
  /** Owner profile: optional working directory; resolved against `defaultCwd`. */
  cwd?: unknown;
  /** Owner profile: base directory for relative paths (absolute, from config). */
  defaultCwd?: string;
  /** Canonicalise the leaf (reads) instead of preserving it (writes/moves/deletes). */
  mustExist?: boolean;
  /** Workspace profile: allow an existing leaf link (delete/rename the entry itself). */
  allowLeafLink?: boolean;
}

export interface ResolvedToolPath {
  /** Absolute, canonicalised path. */
  absolute: string;
  /** Base the path was resolved against; used for display only. */
  root: string;
  /** Workspace-relative in workspace mode, absolute in owner mode. */
  display: string;
}

/**
 * Single resolution entry point shared by every filesystem, exec and agent tool.
 *
 * workspace mode keeps the historic jail: relative paths only, containment and
 * link-escape checks, no absolute paths. owner mode accepts absolute paths on
 * any drive plus relative paths against an optional `cwd`/workspace shortcut.
 */
export function resolveToolPath(
  mode: AccessMode,
  root: string | null,
  input: unknown,
  opts: ToolPathOptions = {},
): ResolvedToolPath {
  const raw = asPathString(input);
  const cwd = typeof opts.cwd === "string" && opts.cwd.length > 0 ? opts.cwd : null;

  if (mode === "owner") {
    const defaultCwd = opts.defaultCwd && opts.defaultCwd.length > 0 ? opts.defaultCwd : process.cwd();
    // A relative cwd hangs off the named shortcut when supplied, otherwise the
    // configured default. An absolute cwd (and an absolute path) always wins.
    const base = cwd
      ? resolveOwnerPath(cwd, { base: root ?? defaultCwd })
      : root ?? defaultCwd;
    const absolute = resolveOwnerPath(raw, { base, mustExist: opts.mustExist });
    return { absolute, root: base, display: absolute };
  }

  if (!root) throw new PathError("a workspace is required in the workspace access profile");
  if (cwd) {
    // Validate the raw path before joining: prefixing baseRel/ would otherwise
    // hide absolute, drive-relative and UNC forms from the workspace checks.
    assertRelativeInput(raw);
    // Optional cwd stays inside the jail: resolve it, then resolve the path against it.
    const base = resolveInWorkspace(root, cwd);
    const rootReal = nearestExisting(resolve(root)).real;
    const baseRel = displayPath(rootReal, base);
    const combined = baseRel === "." ? raw : raw === "." ? baseRel : `${baseRel}/${raw}`;
    const absolute = resolveInWorkspace(root, combined, {
      mustExist: opts.mustExist,
      allowLeafLink: opts.allowLeafLink,
    });
    return { absolute, root: rootReal, display: displayPath(rootReal, absolute) };
  }
  const absolute = resolveInWorkspace(root, raw, {
    mustExist: opts.mustExist,
    allowLeafLink: opts.allowLeafLink,
  });
  const rootReal = nearestExisting(resolve(root)).real;
  return { absolute, root: rootReal, display: displayPath(rootReal, absolute) };
}
