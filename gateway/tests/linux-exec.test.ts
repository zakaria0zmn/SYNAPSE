import { expect, test } from "bun:test";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { BridgeConfig } from "../src/config.ts";
import { loadConfig, writeDefaultConfig } from "../src/config.ts";
import { JobEngine } from "../src/jobs/engine.ts";
import { buildRegistry, executeTool } from "../src/tools/index.ts";
import type { ToolResult } from "../src/tools/types.ts";
import { defaultExecShell, linuxShellPath } from "../src/util/exec-shell.ts";
import { fullPrincipal, makeConfig, makeTempDir, memoryDb, readPrincipal } from "./helpers.ts";

const linuxTest = test.skipIf(process.platform !== "linux");

function data(result: ToolResult) {
  return result.structured as Record<string, any>;
}

async function fixture(
  body: (ctx: ReturnType<typeof makeFixture>) => Promise<void>,
  profile: BridgeConfig["accessProfile"] = "workspace",
  patch: Partial<BridgeConfig["exec"]> = {},
) {
  const root = makeTempDir("synapse-linux-test-");
  const ctx = makeFixture(root, profile, patch);
  try {
    await body(ctx);
  } finally {
    ctx.engine.shutdown();
    try {
      expect(await ctx.engine.waitUntilIdle(2000)).toBe(true);
    } finally {
      ctx.db.close();
      rmSync(root, { recursive: true, force: true });
    }
  }
}

function makeFixture(root: string, profile: BridgeConfig["accessProfile"], patch: Partial<BridgeConfig["exec"]>) {
  const config = makeConfig(root, { accessProfile: profile });
  config.exec = { ...config.exec, shell: "sh", ...patch };
  const db = memoryDb();
  const engine = new JobEngine(db, config);
  const tools = buildRegistry(config);
  const call = (name: string, args: Record<string, unknown>, principal = fullPrincipal) =>
    executeTool(tools, name, args, { db, config, engine, principal });
  return { config, call, db, engine, root };
}

test("shell defaults preserve Windows and choose installed Linux bash before sh", () => {
  expect(defaultExecShell("win32", () => true)).toBe("powershell");
  expect(defaultExecShell("darwin", () => true)).toBe("powershell");
  expect(defaultExecShell("linux", path => path === "/usr/bin/bash")).toBe("bash");
  expect(defaultExecShell("linux", path => path === "/bin/sh")).toBe("sh");
  expect(linuxShellPath("bash", path => path === "/usr/bin/bash")).toBe("/usr/bin/bash");
  expect(linuxShellPath("sh", () => false)).toBeUndefined();
});

linuxTest("new and legacy Linux config select platform defaults without overwriting an explicit choice", () => {
  const root = makeTempDir("synapse-linux-config-");
  try {
    const path = join(root, "config.json");
    const config = writeDefaultConfig(path, "fixture-only-passphrase");
    expect(config.exec.shell).toBe(defaultExecShell());
    expect(loadConfig(path, {}).lab).toBe(true);
    const { shell: _unused, ...legacyExec } = config.exec;
    writeFileSync(path, JSON.stringify({ ...config, exec: legacyExec }));
    expect(loadConfig(path, {}).exec.shell).toBe(defaultExecShell());
    for (const shell of ["sh", "bash", "pwsh"] as const) {
      writeFileSync(path, JSON.stringify({ ...config, exec: { ...config.exec, shell } }));
      expect(loadConfig(path, {}).exec.shell).toBe(shell);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

linuxTest("workspace sh preserves exit status, output, cwd, permissions and idempotency", async () => {
  await fixture(async ({ config, engine, call }) => {
    const info = data(await call("bridge_info", {}, readPrincipal));
    expect(info.platform).toBe("linux");
    expect(info.exec_shell).toBe("sh");

    const args = {
      workspace: "scratch",
      command: 'printf "stdout Linux fixture\\n"; printf "stderr Linux fixture\\n" >&2; pwd; exit 7',
      wait_ms: 3000,
      idempotency_key: "linux-fixture-once",
    };
    const refused = await call("exec", args, readPrincipal);
    expect(refused.isError).toBe(true);
    const result = await call("exec", args);
    const first = data(result);
    expect(first.status).toBe("failed");
    expect(first.exit_code).toBe(7);
    expect(first.cwd).toBe(config.workspaces.scratch?.path);
    expect(result.text).toContain("stdout Linux fixture");
    expect(result.text).toContain("stderr Linux fixture");
    const evidence = engine.output(first.job_id, 0, 4096).chunks;
    expect(evidence.some(c => c.stream === "stderr" && c.data.includes("stderr Linux fixture"))).toBe(true);
    const replay = data(await call("exec", args));
    expect(replay.job_id).toBe(first.job_id);
    expect(replay.deduplicated).toBe(true);
    const readonly = await call("exec", { ...args, workspace: "readonly" });
    expect(data(readonly).error.code).toBe("read_only");
    config.exec.denyPatterns = ["disallowed-fixture-marker"];
    const denied = await call("exec", { ...args, command: "printf disallowed-fixture-marker", idempotency_key: "linux-fixture-denied" });
    expect(data(denied).error.code).toBe("blocked_command");
  });
});

test.skipIf(process.platform !== "linux" || !linuxShellPath("bash"))("Bash syntax is supported without sourcing startup files", async () => {
  await fixture(async ({ root, config, call }) => {
    const startup = join(root, "bash-start-fixture.sh");
    writeFileSync(startup, "printf 'unexpected-fixture-startup\\n'\n");
    config.exec.env.BASH_ENV = startup;
    const response = data(await call("exec", {
      workspace: "scratch", command: 'values=(one two); [[ "${values[1]}" == two ]] && printf "bash-array-ok\\n"',
      wait_ms: 3000,
    }));
    expect(response.status).toBe("succeeded");
    const out = await call("job_get", { job_id: response.job_id });
    expect(out.text).toContain("bash-array-ok");
    expect(out.text).not.toContain("unexpected-fixture-startup");
  }, "workspace", { shell: "bash" });
});

linuxTest("Linux batch runs discrete commands and replays original durable jobs", async () => {
  await fixture(async ({ call, engine }) => {
    const args = { workspace: "scratch", commands: ["printf first-fixture", "printf second-fixture"], idempotency_key: "linux-batch-fixture" };
    const result = data(await call("exec_batch", args));
    expect(result.jobs).toHaveLength(2);
    const complete = await Promise.all(result.jobs.map((job: any) => engine.waitFor(job.job_id, 2500)));
    expect(complete.map(job => job.status)).toEqual(["succeeded", "succeeded"]);
    expect(engine.output(complete[0]!.id, 0, 4096).chunks.map(c => c.data).join("")).toContain("first-fixture");
    expect(engine.output(complete[1]!.id, 0, 4096).chunks.map(c => c.data).join("")).toContain("second-fixture");
    const replay = data(await call("exec_batch", args));
    expect(replay.deduplicated).toBe(true);
    expect(replay.jobs.map((j: any) => j.job_id)).toEqual(result.jobs.map((j: any) => j.job_id));
  });
});

linuxTest("cancel ends the confirmed Linux group while the leader is still present", async () => {
  await fixture(async ({ call, engine }) => {
    const response = data(await call("exec", {
      workspace: "scratch",
      command: "sleep 30 & printf 'fixture-child:%s\\n' \"$!\"; wait",
      wait_ms: 0, timeout_ms: 5000,
    }));
    let childPid = 0;
    for (let n = 0; n < 100 && !childPid; n++) {
      const output = engine.output(response.job_id, 0, 4096).chunks.map(c => c.data).join("");
      childPid = Number(output.match(/fixture-child:(\d+)/)?.[1] ?? 0);
      if (!childPid) await Bun.sleep(10);
    }
    expect(childPid).toBeGreaterThan(0);
    expect(data(await call("job_cancel", { job_id: response.job_id })).status).toBe("cancelled");
    expect(await engine.waitUntilIdle(2000)).toBe(true);
    let active = true;
    for (let n = 0; n < 50 && active; n++) {
      try {
        const stat = readFileSync("/proc/" + childPid + "/stat", "utf8");
        active = !["Z", "X"].includes(stat.slice(stat.lastIndexOf(")") + 2).charAt(0));
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
        active = false;
      }
      if (active) await Bun.sleep(10);
    }
    expect(active).toBe(false);
  });
});

linuxTest("timeout settles safely when the Linux leader exited and a child still holds a pipe", async () => {
  await fixture(async ({ call, engine }) => {
    const response = data(await call("exec", {
      workspace: "scratch",
      command: "(sleep 2; printf 'late-fixture\\n') & printf 'leader-exiting\\n'; exit 0",
      wait_ms: 4000, timeout_ms: 1000,
    }));
    expect(response.status).toBe("timed_out");
    const output = engine.output(response.job_id, 0, 4096).chunks.map(c => c.data).join("");
    expect(output).toContain("leader-exiting");
    expect(output).not.toContain("late-fixture");
  });
});

linuxTest("owner can start a literal POSIX interactive program and send piped input", async () => {
  await fixture(async ({ call, engine }) => {
    const response = data(await call("process_start", {
      program: linuxShellPath("sh")!, args: ["-c", 'IFS= read -r line; printf "input:%s\\n" "$line"'],
      timeout_ms: 4000, idempotency_key: "linux-interactive-fixture",
    }));
    const jobId = String(response.job_id);
    for (let n = 0; n < 100 && !engine.isStdinOpen(jobId); n++) await Bun.sleep(10);
    expect(engine.isStdinOpen(jobId)).toBe(true);
    const send = await call("process_send", {
      job_id: jobId, text: "local-fictional-input\n", close_stdin: true, idempotency_key: "linux-interactive-send",
    });
    expect(send.isError).not.toBe(true);
    expect((await engine.waitFor(jobId, 3000)).status).toBe("succeeded");
    const output = engine.output(jobId, 0, 4096).chunks.map(c => c.data).join("");
    expect(output).toContain("input:local-fictional-input");
  }, "owner");
});
