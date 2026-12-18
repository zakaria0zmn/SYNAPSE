import { z } from "zod";
import { jobSummary } from "../jobs/engine.ts";
import { ok, ToolError, assertExecAllowed, resolveToolCwd, type ToolDef } from "./types.ts";

const workspace = z
  .string()
  .optional()
  .describe("Workspace name from bridge_info. Required in the workspace profile; optional in the owner profile.");

export const agentTools: ToolDef[] = [
  {
    name: "agent_list",
    title: "List local coding agents",
    description: "List coding-agent CLIs configured on this machine (Codex, OpenCode, or custom).",
    scope: "read",
    readOnly: true,
    schema: {},
    async handler(_args, ctx) {
      const agents = Object.entries(ctx.config.agents).map(([name, a]) => ({
        name,
        command: a.command,
        timeout_ms: a.timeoutMs,
      }));
      return ok({ agents });
    },
  },
  {
    name: "agent_run",
    title: "Delegate to a local coding agent",
    description:
      "Start a local coding agent (Codex/OpenCode) on a prompt as a durable job. Returns a job id; poll job_get for its output. Prefer this over many small exec calls for multi-step coding work.",
    scope: "agent",
    readOnly: false,
    destructive: true,
    schema: {
      agent: z.string().describe("Agent name from agent_list."),
      prompt: z.string().min(1).max(60_000),
      workspace,
      cwd: z
        .string()
        .optional()
        .describe("Working directory: relative to the workspace root, or absolute in the owner profile."),
      idempotency_key: z.string().min(8).max(200).optional(),
      wait_ms: z.number().int().min(0).max(120_000).default(5000),
    },
    async handler(args, ctx) {
      const name = String(args.agent);
      const agent = ctx.config.agents[name];
      if (!agent) throw new ToolError(`unknown agent: ${name}`, "unknown_agent");
      const target = resolveToolCwd(ctx, args);
      assertExecAllowed(ctx, target);
      const prompt = String(args.prompt);
      const { job, deduplicated } = ctx.engine.create({
        workspace: target.label,
        kind: "agent",
        command: `${name}: ${prompt.slice(0, 160)}`,
        cwd: target.absolute,
        ownerAccess: target.ownerAccess,
        timeoutMs: agent.timeoutMs,
        idemKey: args.idempotency_key as string | undefined,
        label: name,
        meta: { agent: name, prompt },
      });
      const waited = await ctx.engine.waitFor(job.id, Number(args.wait_ms ?? 5000));
      const page = ctx.engine.output(job.id, 0, 32_000);
      return {
        text: [
          jobSummary(waited),
          deduplicated ? "(deduplicated)" : "",
          page.chunks.length ? `--- agent output ---\n${page.chunks.map((c) => c.data).join("")}` : "",
          waited.status === "running" || waited.status === "queued"
            ? `[agent running: poll job_get { job_id: "${job.id}" }]`
            : "",
        ]
          .filter(Boolean)
          .join("\n"),
        structured: {
          job_id: job.id,
          agent: name,
          workspace: target.label,
          cwd: target.absolute,
          status: waited.status,
          next_seq: page.nextSeq,
          deduplicated,
        },
        isError: waited.status === "failed" || waited.status === "timed_out",
      };
    },
  },
];
