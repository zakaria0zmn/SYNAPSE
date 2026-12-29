import { z } from "zod";
import { ok, ToolError, assertExecAllowed, resolveToolCwd, type ToolDef } from "./types.ts";
import { jobSummary, jobTimings } from "../jobs/engine.ts";

const workspace = z
  .string()
  .optional()
  .describe("Workspace name from bridge_info. Required in the workspace profile; optional in the owner profile.");

const cwd = z
  .string()
  .optional()
  .describe("Working directory: relative to the workspace root, or absolute in the owner profile.");

export const execTools: ToolDef[] = [
  {
    name: "exec",
    title: "Run command",
    description:
      "Run a command with the configured shell as a durable background job. Returns immediately with a job id after wait_ms. Poll job_get for completion. Use idempotency_key so retries never run twice.",
    scope: "exec",
    readOnly: false,
    destructive: true,
    schema: {
      workspace,
      command: z.string().min(1).describe("Command text passed to the shell's stdin."),
      cwd,
      timeout_ms: z.number().int().min(1000).max(900_000).optional().describe("Stop the running job after this long."),
      wait_ms: z.number().int().min(0).max(120_000).default(8000).describe("Block this long for completion before returning."),
      shell: z.enum(["powershell", "pwsh", "cmd", "bash", "sh"]).optional().describe("Optional shell override. On Windows, use 'cmd' for fast (~30ms) CLI one-liners (git, bun, python, rg) to skip PowerShell startup overhead."),
      idempotency_key: z.string().min(8).max(200).optional().describe("Stable key; a retry with the same key returns the original job."),
    },
    async handler(args, ctx) {
      const target = resolveToolCwd(ctx, args);
      assertExecAllowed(ctx, target);
      const { job, deduplicated } = ctx.engine.create({
        workspace: target.label,
        command: String(args.command),
        cwd: target.absolute,
        ownerAccess: target.ownerAccess,
        timeoutMs: args.timeout_ms as number | undefined,
        idemKey: args.idempotency_key as string | undefined,
        meta: args.shell ? { shell: String(args.shell) } : undefined,
      });
      const waited = await ctx.engine.waitFor(job.id, Number(args.wait_ms ?? 8000));
      const page = ctx.engine.output(job.id, 0, 48_000);
      const output = page.chunks.map((c) => c.data).join("");
      return {
        text: [
          jobSummary(waited),
          deduplicated ? "(deduplicated: existing job returned)" : "",
          output ? `--- output ---\n${output}` : "",
          page.hasMore ? `[more output pending: call job_get with since_seq=${page.nextSeq}]` : "",
          waited.status === "queued" || waited.status === "running"
            ? `[still running: poll job_get { job_id: "${job.id}" }]`
            : "",
        ]
          .filter(Boolean)
          .join("\n"),
        structured: {
          job_id: job.id,
          workspace: target.label,
          cwd: target.absolute,
          status: waited.status,
          exit_code: waited.exitCode,
          deduplicated,
          next_seq: page.nextSeq,
          has_more_output: page.hasMore,
          truncated: page.truncated,
          duration_ms: waited.startedAt && waited.endedAt ? waited.endedAt - waited.startedAt : null,
          timings: jobTimings(waited, ctx.engine.firstOutputAt(job.id)),
        },
        isError: waited.status === "failed" || waited.status === "timed_out",
      };
    },
  },
  {
    name: "exec_batch",
    title: "Submit independent commands together",
    description: "Submit one to eight explicitly listed independent commands in one request to reduce call overhead. Each is a separate durable job. Use exec with one script for dependent steps. Reuse the batch key on retry and use job_get_many for results.",
    scope: "exec",
    readOnly: false,
    destructive: true,
    schema: {
      workspace,
      cwd,
      commands: z.array(z.string().min(1).max(6000)).min(1).max(8)
        .describe("Independent command texts in request order; jobs may run concurrently."),
      timeout_ms: z.number().int().min(1000).max(900_000).optional(),
      shell: z.enum(["powershell", "pwsh", "cmd", "bash", "sh"]).optional().describe("Optional shell override for all commands in this batch."),
      idempotency_key: z.string().min(8).max(200).describe("Required stable batch key; retry with the same commands and key."),
    },
    async handler(args, ctx) {
      const target = resolveToolCwd(ctx, args);
      assertExecAllowed(ctx, target);
      const { jobs, deduplicated } = ctx.engine.createExecBatch({
        workspace: target.label,
        cwd: target.absolute,
        ownerAccess: target.ownerAccess,
        timeoutMs: args.timeout_ms as number | undefined,
        meta: args.shell ? { shell: String(args.shell) } : undefined,
      }, args.commands as string[], String(args.idempotency_key));
      return ok({
        workspace: target.label,
        deduplicated,
        jobs: jobs.map(job => ({ job_id: job.id, status: job.status, exit_code: job.exitCode })),
      });
    },
  },
  {
    name: "job_get_many",
    title: "Get status and previews for several jobs",
    description: "Read one to eight existing job statuses and bounded output previews in one call. No jobs are started or restarted. Use job_get with a cursor for complete output.",
    scope: "exec",
    readOnly: true,
    schema: {
      job_ids: z.array(z.string().uuid()).min(1).max(8),
      wait_ms: z.number().int().min(0).max(10_000).default(0),
      preview_bytes: z.number().int().min(0).max(4096).default(1024),
    },
    async handler(args, ctx) {
      const ids = args.job_ids as string[];
      if (new Set(ids).size !== ids.length) throw new ToolError("Send each job ID once", "invalid_arguments");
      const jobs = await Promise.all(ids.map(async id => {
        const before = ctx.engine.get(id);
        if (!before) return { job_id: id, status: "unknown", error: "unknown_job" };
        const job = await ctx.engine.waitFor(id, Number(args.wait_ms));
        const active = job.status === "running" || job.status === "queued";
        const limit = Number(args.preview_bytes);
        const page = limit > 0 ? ctx.engine.output(id, 0, limit) : undefined;
        const bytes = Buffer.from(page?.chunks.map(chunk => chunk.data).join("") ?? "", "utf8");
        const preview = new TextDecoder().decode(bytes.subarray(0, limit), { stream: bytes.length > limit });
        return {
          job_id: id,
          status: job.status,
          exit_code: job.exitCode,
          error: job.error,
          output_preview: preview,
          output_bytes: job.outputBytes,
          output_complete: !active && !job.truncated && !page?.hasMore && bytes.length <= limit &&
            (limit > 0 || job.outputBytes === 0),
        };
      }));
      const blocks = jobs.map((job) => {
        if (job.status === "unknown") return `## ${job.job_id} unknown job`;
        const head = `## ${job.job_id} ${job.status} exit=${job.exit_code ?? "-"} output=${job.output_bytes}B ${job.output_complete ? "complete" : "preview"}`;
        return job.output_preview ? `${head}\n${job.output_preview}` : head;
      });
      return ok({ jobs }, blocks.join("\n\n"));
    },
  },
  {
    name: "job_get",
    title: "Get job status and output",
    description:
      "Return status plus the next page of output for a job. Pass since_seq from the previous response to fetch only new output. Blocks up to wait_ms for a terminal state.",
    scope: "exec",
    readOnly: true,
    schema: {
      job_id: z.string(),
      since_seq: z.number().int().min(0).default(0),
      max_bytes: z.number().int().min(1000).max(200_000).default(48_000),
      wait_ms: z.number().int().min(0).max(120_000).default(0),
    },
    async handler(args, ctx) {
      const id = String(args.job_id);
      const waited = Number(args.wait_ms ?? 0) > 0 ? await ctx.engine.waitFor(id, Number(args.wait_ms)) : ctx.engine.get(id);
      if (!waited) throw new ToolError(`unknown job: ${id}`, "unknown_job");
      const page = ctx.engine.output(id, Number(args.since_seq ?? 0), Number(args.max_bytes ?? 48_000));
      const output = page.chunks.map((c) => c.data).join("");
      return {
        text: [jobSummary(waited), output ? `--- output ---\n${output}` : "--- no new output ---", page.hasMore ? `[more: since_seq=${page.nextSeq}]` : ""]
          .filter(Boolean)
          .join("\n"),
        structured: {
          job_id: id,
          status: waited.status,
          exit_code: waited.exitCode,
          error: waited.error,
          ...(waited.kind === "interactive" ? { stdin_open: ctx.engine.isStdinOpen(id) } : {}),
          next_seq: page.nextSeq,
          has_more: page.hasMore,
          truncated: page.truncated,
          output_bytes: page.outputBytes,
          timings: jobTimings(waited, ctx.engine.firstOutputAt(id)),
        },
        isError: waited.status === "failed" || waited.status === "timed_out",
      };
    },
  },
  {
    name: "job_list",
    title: "List jobs",
    description: "List recent jobs for a workspace, newest first.",
    scope: "exec",
    readOnly: true,
    schema: {
      workspace: workspace.describe("Optional workspace name filter; owner-profile jobs use '@owner'."),
      status: z.enum(["queued", "running", "succeeded", "failed", "cancelled", "timed_out", "interrupted"]).optional(),
      limit: z.number().int().min(1).max(100).default(20),
    },
    async handler(args, ctx) {
      const jobs = ctx.engine.list({
        workspace: args.workspace ? String(args.workspace) : undefined,
        status: args.status ? String(args.status) : undefined,
        limit: Number(args.limit ?? 20),
      });
      return ok(
        {
          jobs: jobs.map((j) => ({
            id: j.id,
            workspace: j.workspace,
            status: j.status,
            exit_code: j.exitCode,
            command: j.command.length > 160 ? j.command.slice(0, 160) + "…" : j.command,
            created_at: new Date(j.createdAt).toISOString(),
            duration_ms: j.startedAt && j.endedAt ? j.endedAt - j.startedAt : null,
          })),
        },
        jobs.length ? jobs.map((j) => jobSummary(j)).join("\n") : "no jobs",
      );
    },
  },
  {
    name: "job_cancel",
    title: "Cancel job",
    description: "Cancel a queued or running job. On Linux, stops processes in the job’s tracked process group.",
    scope: "exec",
    readOnly: false,
    destructive: true,
    schema: { job_id: z.string() },
    async handler(args, ctx) {
      const job = ctx.engine.cancel(String(args.job_id));
      return ok({ job_id: job.id, status: job.status, error: job.error }, jobSummary(job));
    },
  },
  {
    name: "proc_list",
    title: "List processes",
    description: "List processes with pid, name, memory and start time, heaviest first. Linux lists the gateway account's processes.",
    scope: "exec",
    readOnly: true,
    schema: { limit: z.number().int().min(1).max(200).default(40) },
    async handler(args, ctx) {
      const limit = Number(args.limit ?? 40);
      if (process.platform === "linux") {
        const ps = Bun.which("ps", { PATH: "/usr/bin:/bin" });
        if (!ps) throw new ToolError("Linux proc_list requires ps from procps.", "proc_list_unavailable");
        const proc = Bun.spawnSync({
          cmd: [ps, "-u", String(process.geteuid!()), "-o", "pid=,rss=,etimes=,comm=", "--sort=-rss"],
          stdout: "pipe",
          stderr: "pipe",
          env: { PATH: "/usr/bin:/bin", LC_ALL: "C" },
          timeout: 20_000,
        });
        if (proc.exitCode !== 0) throw new ToolError("Linux proc_list failed; verify procps is installed.", "proc_list_failed");
        const now = Date.now();
        const list = [];
        for (const line of proc.stdout.toString("utf8").split("\n")) {
          const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(line);
          if (!match) continue;
          const [, pid, rssKiB, elapsedSeconds, name] = match;
          list.push({
            Id: Number(pid),
            ProcessName: name,
            MB: Math.round(Number(rssKiB) / 1024 * 10) / 10,
            StartTime: new Date(now - Number(elapsedSeconds) * 1000).toISOString(),
          });
          if (list.length >= limit) break;
        }
        return ok({ count: list.length, processes: list });
      }
      if (process.platform !== "win32") throw new ToolError("proc_list is supported on Windows and Linux.", "unsupported_platform");
      const script = `@(Get-Process | Sort-Object -Property WorkingSet64 -Descending | Select-Object -First ${limit} Id,ProcessName,@{n='MB';e={[math]::Round($_.WorkingSet64/1MB,1)}},StartTime) | ConvertTo-Json -Compress`;
      const proc = Bun.spawnSync({
        cmd: ["powershell", "-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script],
        stdout: "pipe",
        stderr: "pipe",
        timeout: 20_000,
      });
      if (proc.exitCode !== 0) throw new ToolError(proc.stderr.toString().slice(0, 500) || "proc_list failed", "proc_list_failed");
      const raw = proc.stdout.toString("utf8").trim() || "[]";
      const parsed = JSON.parse(raw) as unknown;
      const list = (Array.isArray(parsed) ? parsed : [parsed]) as Array<Record<string, unknown>>;
      return ok({ count: list.length, processes: list });
    },
  },
  {
    name: "proc_kill",
    title: "Kill process",
    description: "Windows only: terminate a process tree by pid. Requires confirm=true. System and gateway pids are refused.",
    scope: "exec",
    readOnly: false,
    destructive: true,
    schema: {
      pid: z.number().int().min(1),
      confirm: z.boolean(),
    },
    async handler(args, ctx) {
      const pid = Number(args.pid);
      if (args.confirm !== true) throw new ToolError("confirm must be true", "confirmation_required");
      if (process.platform !== "win32") throw new ToolError("proc_kill is Windows-only. Cancel Linux gateway jobs by job ID with job_cancel.", "unsupported_platform");
      if (pid <= 4) throw new ToolError("refusing to kill a system pid", "unsafe_pid");
      if (pid === process.pid || pid === process.ppid) throw new ToolError("refusing to kill the gateway", "unsafe_pid");
      const proc = Bun.spawnSync({ cmd: ["taskkill", "/PID", String(pid), "/T", "/F"], stdout: "pipe", stderr: "pipe", timeout: 15_000 });
      const text = (proc.stdout.toString() + proc.stderr.toString()).trim();
      return { text, structured: { pid, exit_code: proc.exitCode }, isError: proc.exitCode !== 0 };
    },
  },
];
