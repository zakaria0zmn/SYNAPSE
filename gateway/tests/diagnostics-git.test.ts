import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { JobEngine } from "../src/jobs/engine.ts";
import { buildRegistry, executeTool } from "../src/tools/index.ts";
import type { ToolResult } from "../src/tools/types.ts";
import { parseDiagnostics } from "../src/projects/diagnostics.ts";
import { defaultExecShell } from "../src/util/exec-shell.ts";
import { fullPrincipal, makeConfig, makeOwnerConfig, makeTempDir, memoryDb } from "./helpers.ts";

function git(cwd: string, ...args: string[]) {
  const binary = Bun.which(process.platform === "win32" ? "git.exe" : "git", { cwd: process.execPath });
  if (!binary) throw Error("Git is required for this test.");
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key))),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
  };
  const result = Bun.spawnSync([binary, "-c", "core.hooksPath=" + join(cwd, "unused-hooks"), ...args], { cwd, env });
  if (result.exitCode !== 0) throw Error("Git fixture setup failed: " + result.stderr.toString());
  return result.stdout.toString().trim();
}

function structured(result: ToolResult): Record<string, any> {
  return result.structured as Record<string, any>;
}

async function call(name: string, args: Record<string, unknown>, ctx: any, principal = fullPrincipal): Promise<ToolResult> {
  return executeTool(buildRegistry(ctx.config), name, args, { ...ctx, principal });
}

function fixture(root: string): void {
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "package.json"), JSON.stringify({
    name: "diagnostic-fixture", packageManager: "bun@1.4.0",
    scripts: { test: "bun run check.ts" },
    description: "Diagnostic fixture.",
  }, null, 2));
  writeFileSync(join(root, "check.ts"), [
    "console.error('src/broken.ts(4,2): error TS9999: fixture diagnostic');",
    "console.log('1 failed, 2 passed');",
    "process.exit(1);",
    "",
  ].join("\n"));
  writeFileSync(join(root, "src", "index.ts"), "export function fixtureSymbol() { return 1; }\n");
  git(root, "init", "-b", "main");
  git(root, "add", "--", ".");
  git(root, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-m", "fixture");
}

test("diagnostic parsers extract locations, codes, tests and warnings deterministically", () => {
  const typescript = parseDiagnostics("npx tsc --noEmit", [
    "src/a.ts(12,4): error TS2322: Type 'string' is not assignable to type 'number'.",
    "src/b.ts:8:1 - warning TS6133: 'x' is declared but never used.",
    "Tests: 2 failed, 7 passed, 1 skipped",
  ].join("\n"), 1);
  expect(typescript.adapter).toBe("build");
  expect(typescript.errors[0]!.path).toBe("src/a.ts");
  expect(typescript.errors[0]!.line).toBe(12);
  expect(typescript.errors[0]!.code).toBe("TS2322");
  expect(typescript.warnings[0]!.path).toBe("src/b.ts");
  expect(typescript.tests.failed).toBe(2);
  expect(typescript.tests.passed).toBe(7);

  const cargo = parseDiagnostics("cargo test", [
    "error[E0308]: mismatched types",
    " --> src/main.rs:10:5",
    "warning: unused variable: `x`",
    " --> src/lib.rs:2:9",
    "test result: FAILED. 1 passed; 1 failed; 0 ignored",
  ].join("\n"), 101);
  expect(cargo.adapter).toBe("cargo");
  expect(cargo.errors[0]!.code).toBe("E0308");
  expect(cargo.errors[0]!.path).toBe("src/main.rs");
  expect(cargo.errors[0]!.line).toBe(10);
  expect(cargo.warnings[0]!.path).toBe("src/lib.rs");

  const python = parseDiagnostics("python -m pytest", [
    "FAILED tests/test_math.py::test_add - AssertionError: expected 4",
    "E   assert 3 == 4",
    "1 failed, 2 passed",
  ].join("\n"), 1);
  expect(python.adapter).toBe("python");
  expect(python.errors[0]!.path).toBe("tests/test_math.py");
  expect(python.errors[0]!.code).toBe("test_add");
  expect(python.tests.failed).toBe(1);
});

test.skipIf(!["win32", "linux"].includes(process.platform))("diagnostics_run executes a registered project command and retains evidence", async () => {
  const root = makeTempDir("bridge-diagnostics-");
  const projectRoot = join(root, "fixture");
  mkdirSync(projectRoot, { recursive: true });
  fixture(projectRoot);
  const config = makeOwnerConfig(root);
  config.exec.shell = defaultExecShell();
  const db = memoryDb();
  const engine = new JobEngine(db, config);
  const ctx = { db, config, engine };
  try {
    const project = structured(await call("project_register", { path: projectRoot }, ctx)).project;
    const result = await call("diagnostics_run", { project: project.id, command: "test", wait_ms: 20_000 }, ctx);
    const data = structured(result);
    expect(data.status).toBe("failed");
    expect(data.exit_code).toBe(1);
    expect(data.diagnostics.adapter).toBe("javascript");
    expect(data.diagnostics.errors.some((item: any) => item.code === "TS9999")).toBe(true);
    expect(data.diagnostics.tests.failed).toBe(1);
    expect(data.diagnostics.tests.passed).toBe(2);
    expect(data.output.retained_evidence.tool).toBe("job_get");
    expect(result.isError).toBe(true);

    const job = await call("job_get", { job_id: data.job_id, wait_ms: 1000 }, ctx);
    expect(job.isError).toBe(true);
    expect(job.text).toContain("fixture diagnostic");
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}, 30_000);

test("diagnostics_run refuses unknown commands and non-executable workspaces", async () => {
  const root = makeTempDir("bridge-diagnostics-denied-");
  const projectRoot = join(root, "fixture");
  mkdirSync(projectRoot, { recursive: true });
  fixture(projectRoot);
  const workspaceConfig = makeConfig(root, {
    workspaces: { scratch: { path: root, description: "read only", allowExec: false } },
  });
  const workspaceDb = memoryDb();
  const workspaceEngine = new JobEngine(workspaceDb, workspaceConfig);
  const workspaceCtx = { db: workspaceDb, config: workspaceConfig, engine: workspaceEngine };
  const ownerConfig = makeOwnerConfig(root);
  const ownerDb = memoryDb();
  const ownerEngine = new JobEngine(ownerDb, ownerConfig);
  const ownerCtx = { db: ownerDb, config: ownerConfig, engine: ownerEngine };
  try {
    const project = structured(await call("project_register", { workspace: "scratch", path: "fixture" }, workspaceCtx)).project;
    const denied = await call("diagnostics_run", { project: project.id, command: "test" }, workspaceCtx);
    expect(denied.isError).toBe(true);
    expect((denied.structured as any).error.code).toBe("exec_denied");

    const ownerProject = structured(await call("project_register", { path: projectRoot }, ownerCtx)).project;
    const unknown = await call("diagnostics_run", { project: ownerProject.id, command: "publish" }, ownerCtx);
    expect(unknown.isError).toBe(true);
    expect((unknown.structured as any).error.code).toBe("unsupported_operation");
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}, 30_000);

test("git_diff and git_worktrees inspect changes without mutation", async () => {
  const root = makeTempDir("bridge-git-diff-");
  const repoRoot = join(root, "repo");
  mkdirSync(repoRoot, { recursive: true });
  fixture(repoRoot);
  writeFileSync(join(repoRoot, "src", "index.ts"), "export function fixtureSymbol() { return 2; }\n");
  writeFileSync(join(repoRoot, "src", "new.ts"), "export const newFile = true;\n");
  git(repoRoot, "add", "src/new.ts");
  writeFileSync(join(repoRoot, "src", "index.ts"), "export function fixtureSymbol() { return 3; }\n");
  const config = makeOwnerConfig(root);
  const db = memoryDb();
  const engine = new JobEngine(db, config);
  const ctx = { db, config, engine };
  try {
    const stat = structured(await call("git_diff", { path: repoRoot, files_only: true, staged: true }, ctx));
    expect(stat.mode).toBe("stat");
    expect(stat.files.some((file: any) => file.path === "src/new.ts")).toBe(true);
    const unstaged = structured(await call("git_diff", { path: repoRoot, files_only: true }, ctx));
    expect(unstaged.files.some((file: any) => file.path === "src/index.ts")).toBe(true);
    expect(unstaged.files.some((file: any) => file.path === "src/new.ts")).toBe(false);
    const patch = structured(await call("git_diff", { path: repoRoot, file: "src/index.ts" }, ctx));
    expect(patch.mode).toBe("patch");
    expect(patch.files[0].path).toBe("src/index.ts");
    expect(patch.patch).toContain("return 3");
    const worktrees = structured(await call("git_worktrees", { path: repoRoot }, ctx));
    expect(worktrees.total).toBeGreaterThanOrEqual(1);
    expect(worktrees.worktrees[0].path).toContain("repo");
    expect(worktrees.worktrees[0].branch).toBe("main");
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("patch_plan validates versions and conflicts without writing", async () => {
  const root = makeTempDir("bridge-patch-plan-");
  const projectRoot = join(root, "fixture");
  mkdirSync(projectRoot, { recursive: true });
  fixture(projectRoot);
  const config = makeOwnerConfig(root);
  const db = memoryDb();
  const engine = new JobEngine(db, config);
  const ctx = { db, config, engine };
  try {
    const project = structured(await call("project_register", { path: projectRoot }, ctx)).project;
    const before = structured(await call("fs_read", { path: join(projectRoot, "src", "index.ts") }, ctx));
    const ready = structured(await call("patch_plan", {
      project: project.id,
      changes: [{ path: "src/index.ts", old_text: "return 1;", new_text: "return 2;", expected_version: before.version_token }],
    }, ctx));
    expect(ready.ready_count).toBe(1);
    expect(ready.conflict_count).toBe(0);
    expect(ready.changes[0].next_version).toMatch(/^sha256:/);
    expect(ready.apply_supported).toBe(false);

    const mismatch = structured(await call("patch_plan", {
      project: project.id,
      changes: [{ path: "src/index.ts", old_text: "return 1;", new_text: "return 2;", expected_version: "sha256:" + "0".repeat(64) }],
    }, ctx));
    expect(mismatch.conflict_count).toBe(1);
    expect(mismatch.changes[0].problems).toContain("expected_version does not match current content");

    const ambiguous = structured(await call("patch_plan", {
      project: project.id,
      changes: [{ path: "check.ts", old_text: "error", new_text: "changed" }],
    }, ctx));
    expect(ambiguous.conflict_count).toBe(1);
    expect(ambiguous.changes[0].occurrences).toBeGreaterThan(1);

    const traversal = structured(await call("patch_plan", {
      project: project.id,
      changes: [{ path: "../outside.txt", old_text: "x", new_text: "y" }],
    }, ctx));
    expect(traversal.conflict_count).toBe(1);
    expect(traversal.changes[0].error.code).toBe("path_not_allowed");
    expect(readFileSync(join(projectRoot, "src", "index.ts"), "utf8")).toContain("return 1;");
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
