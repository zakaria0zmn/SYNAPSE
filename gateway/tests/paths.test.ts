import { describe, expect, test } from "bun:test";
import { symlinkSync, writeFileSync, mkdirSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { PathError, resolveInWorkspace, resolveToolPath } from "../src/util/paths.ts";
import { makeTempDir } from "./helpers.ts";

describe("resolveInWorkspace", () => {
  const root = makeTempDir("paths-");

  test("accepts a nested relative path", () => {
    mkdirSync(join(root, "a/b"), { recursive: true });
    expect(resolveInWorkspace(root, "a/b/c.txt")).toContain("c.txt");
  });

  test("rejects absolute paths", () => {
    expect(() => resolveInWorkspace(root, "C:\\Windows\\System32")).toThrow(PathError);
    expect(() => resolveInWorkspace(root, "\\\\server\\share")).toThrow(PathError);
  });

  test("rejects traversal", () => {
    expect(() => resolveInWorkspace(root, "../outside")).toThrow(PathError);
    expect(() => resolveInWorkspace(root, "a/../../outside")).toThrow(PathError);
  });

  test("rejects NUL bytes", () => {
    expect(() => resolveInWorkspace(root, "a\0b")).toThrow(PathError);
  });

  test("rejects a symlink that leaves the workspace", () => {
    const outside = makeTempDir("paths-outside-");
    writeFileSync(join(outside, "secret.txt"), "nope");
    try {
      symlinkSync(outside, join(root, "link"), "junction");
    } catch {
      return; // creating links needs privileges on some systems
    }
    expect(() => resolveInWorkspace(root, "link/secret.txt", { mustExist: true })).toThrow(PathError);
  });

  test("rejects writing through an existing file symlink pointing outside", () => {
    const outside = makeTempDir("paths-outside-file-");
    const outsideFile = join(outside, "secret.txt");
    writeFileSync(outsideFile, "untouched");
    try {
      symlinkSync(outsideFile, join(root, "escape.txt"), "file");
    } catch {
      return;
    }
    expect(() => resolveInWorkspace(root, "escape.txt")).toThrow(PathError);
  });

  test("allowLeafLink keeps the entry itself but still jails the parent chain", () => {
    const outside = makeTempDir("paths-leaf-");
    writeFileSync(join(outside, "secret.txt"), "untouched");
    let linked = true;
    try {
      symlinkSync(outside, join(root, "leaflink"), "junction");
    } catch {
      linked = false;
    }
    if (!linked) return;
    // The link entry itself may be renamed or deleted.
    const entry = resolveInWorkspace(root, "leaflink", { allowLeafLink: true });
    expect(entry).toContain("leaflink");
    // Anything reached *through* the link is still refused.
    expect(() => resolveInWorkspace(root, "leaflink/secret.txt", { allowLeafLink: true })).toThrow(PathError);
  });
});

describe("resolveToolPath (workspace profile)", () => {
  const root = makeTempDir("paths-ws-");

  test("requires a workspace root", () => {
    expect(() => resolveToolPath("workspace", null, "a.txt")).toThrow(PathError);
  });

  test("resolves a relative path and reports a workspace-relative display", () => {
    const resolved = resolveToolPath("workspace", root, "sub/a.txt");
    expect(resolved.absolute).toBe(resolve(root, "sub/a.txt"));
    expect(resolved.display).toBe("sub/a.txt");
  });

  test("an optional cwd stays inside the jail", () => {
    mkdirSync(join(root, "sub"), { recursive: true });
    const resolved = resolveToolPath("workspace", root, "a.txt", { cwd: "sub" });
    expect(resolved.display).toBe("sub/a.txt");
    expect(() => resolveToolPath("workspace", root, "a.txt", { cwd: "../.." })).toThrow(PathError);
  });

  test("absolute paths are refused", () => {
    expect(() => resolveToolPath("workspace", root, resolve(root, "a.txt"))).toThrow(PathError);
  });

  test("a supplied cwd does not hide absolute, drive-relative or UNC paths", () => {
    mkdirSync(join(root, "cwd-child"), { recursive: true });
    for (const bad of [resolve(root, "a.txt"), "C:relative.txt", "\\\\server\\share\\a.txt"]) {
      expect(() => resolveToolPath("workspace", root, bad, { cwd: "cwd-child" })).toThrow(PathError);
    }
  });

  test("a cwd plus parent traversal still works while the final path stays inside", () => {
    mkdirSync(join(root, "cwd-child"), { recursive: true });
    const resolved = resolveToolPath("workspace", root, "../inside.txt", { cwd: "cwd-child" });
    expect(resolved.absolute).toBe(resolve(root, "inside.txt"));
    expect(resolved.display).toBe("inside.txt");
  });
});

describe("resolveToolPath (owner profile)", () => {
  const base = makeTempDir("paths-owner-");

  test("accepts absolute paths on any drive", () => {
    const abs = resolve(base, "deep/file.txt");
    const resolved = resolveToolPath("owner", null, abs, { defaultCwd: base });
    expect(resolved.absolute).toBe(abs);
    expect(resolved.display).toBe(abs);
  });

  test("resolves relative paths against the default cwd", () => {
    const resolved = resolveToolPath("owner", null, "file.txt", { defaultCwd: base });
    expect(resolved.absolute).toBe(resolve(base, "file.txt"));
  });

  test("a named shortcut becomes the base, and a relative cwd hangs off it", () => {
    const shortcut = join(base, "shortcut");
    mkdirSync(shortcut, { recursive: true });
    const resolved = resolveToolPath("owner", shortcut, "file.txt", { cwd: "nested", defaultCwd: base });
    expect(resolved.absolute).toBe(resolve(shortcut, "nested/file.txt"));
  });

  test("an absolute cwd wins over the shortcut", () => {
    const shortcut = join(base, "shortcut");
    const elsewhere = join(base, "elsewhere");
    const resolved = resolveToolPath("owner", shortcut, "file.txt", { cwd: elsewhere, defaultCwd: base });
    expect(resolved.absolute).toBe(resolve(elsewhere, "file.txt"));
  });

  test("keeps unicode and spaces", () => {
    const resolved = resolveToolPath("owner", null, "Ünïcödé ñame/файл with spaces.txt", { defaultCwd: base });
    expect(resolved.absolute).toContain("Ünïcödé ñame");
    expect(resolved.absolute).toContain("файл with spaces.txt");
  });

  test.skipIf(process.platform !== "win32")("accepts a Windows extended-length path", () => {
    const target = join(base, "extended.txt");
    writeFileSync(target, "x");
    const resolved = resolveToolPath("owner", null, `\\\\?\\${target}`, { defaultCwd: base, mustExist: true });
    expect(resolved.absolute).toBe(target);
  });

  test("rejects drive-relative paths and NUL bytes", () => {
    expect(() => resolveToolPath("owner", null, "C:relative.txt", { defaultCwd: base })).toThrow(PathError);
    expect(() => resolveToolPath("owner", null, "a\0b", { defaultCwd: base })).toThrow(PathError);
  });

  test("a missing path with mustExist reports the OS error", () => {
    expect(() => resolveToolPath("owner", null, join(base, "missing.txt"), { defaultCwd: base, mustExist: true })).toThrow();
  });

  test("falls back to the process cwd when no default cwd is configured", () => {
    const resolved = resolveToolPath("owner", null, "file.txt");
    expect(isAbsolute(resolved.absolute)).toBe(true);
    expect(resolved.absolute).toBe(resolve(process.cwd(), "file.txt"));
  });
});
