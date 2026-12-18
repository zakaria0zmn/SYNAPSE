import { z } from "zod";
import { ok, resolveToolCwd, ToolError, type ToolDef } from "./types.ts";

const workspace = z.string().optional().describe("Optional owner workspace shortcut.");
const cwd = z.string().optional().describe("Working directory; the owner can use an absolute path.");
const key = z.string().min(8).max(200);

export const processTools: ToolDef[] = [
  {
    name: "process_start",
    title: "Start an interactive process",
    description: "Launch an executable with explicit arguments and keep its stdin open. No shell is added automatically. Poll job_get for prompts and use process_send for input; use job_cancel to stop. Pipe-based programs only, not a graphical terminal or PTY.",
    scope: "exec",
    readOnly: false,
    destructive: true,
    schema: {
      program: z.string().min(1).max(1024).describe("Executable name or absolute executable path."),
      args: z.array(z.string().max(4096)).max(64).default([]).describe("Literal argument list, not shell source."),
      workspace,
      cwd,
      timeout_ms: z.number().int().min(1000).max(900_000).default(300_000),
      idempotency_key: key.describe("Required launch key; reuse it to recover the same process after a timeout."),
    },
    async handler(args, ctx) {
      if (ctx.config.accessProfile !== "owner") throw new ToolError("Interactive processes require the owner profile", "owner_profile_required");
      const target = resolveToolCwd(ctx, args);
      const program = String(args.program);
      const argv = args.args as string[];
      if ([program, ...argv].some(arg => arg.includes("\0"))) throw new ToolError("Arguments cannot contain NUL", "invalid_arguments");
      const { job, deduplicated } = ctx.engine.createInteractive({
        workspace: target.label, cwd: target.absolute, program, args: argv,
        timeoutMs: Number(args.timeout_ms), key: String(args.idempotency_key),
      });
      return ok({
        job_id: job.id, status: job.status, stdin_open: ctx.engine.isStdinOpen(job.id), deduplicated,
      });
    },
  },
  {
    name: "process_send",
    title: "Send input to an interactive process",
    description: "Send literal UTF-8 input to an existing interactive process. Include the newline yourself when needed. Can close stdin to send EOF. Use a unique key for each intentional write; retry only with the same key. A receipt means delivery to stdin, not that the program acted on it.",
    scope: "exec",
    readOnly: false,
    destructive: true,
    schema: {
      job_id: z.string().uuid(),
      text: z.string().max(8192).default("").describe("Text to send, including any newline. Do not send passwords or tokens."),
      close_stdin: z.boolean().default(false).describe("Send EOF after any supplied text."),
      idempotency_key: key.describe("Stable key for this one input message or EOF."),
    },
    async handler(args, ctx) {
      return ok(await ctx.engine.sendInteractive(
        String(args.job_id), String(args.text), Boolean(args.close_stdin), String(args.idempotency_key),
      ));
    },
  },
];
