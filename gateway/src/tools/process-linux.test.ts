import { expect, test } from "bun:test";
import { execTools } from "./exec.ts";
import type { ToolContext } from "./types.ts";

const ctx = {} as ToolContext; // These tools do not consult workspace state.

test.skipIf(process.platform !== "linux")("proc_list returns bounded procps metadata on Linux", async () => {
  const tool = execTools.find(tool => tool.name === "proc_list")!;
  const response = await tool.handler({ limit: 4 }, ctx);
  const data = response.structured as { count: number; processes: Array<{
    Id: number; ProcessName: string; MB: number; StartTime: string;
  }> };
  expect(data.count).toBe(data.processes.length);
  expect(data.count).toBeGreaterThan(0);
  expect(data.count).toBeLessThanOrEqual(4);
  for (const row of data.processes) {
    expect(Number.isInteger(row.Id) && row.Id > 0).toBe(true);
    expect(row.ProcessName.length).toBeGreaterThan(0);
    expect(Number.isFinite(row.MB) && row.MB >= 0).toBe(true);
    expect(Number.isNaN(Date.parse(row.StartTime))).toBe(false);
  }
});

test.skipIf(process.platform !== "linux")("arbitrary PID termination remains unavailable on Linux", async () => {
  const tool = execTools.find(tool => tool.name === "proc_kill")!;
  await expect(tool.handler({ pid: process.pid, confirm: true }, ctx)).rejects.toMatchObject({
    code: "unsupported_platform",
  });
});
