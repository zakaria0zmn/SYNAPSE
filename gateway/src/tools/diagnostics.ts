import { createHash } from "node:crypto";
import { relative } from "node:path";
import { z } from "zod";
import { parseDiagnostics } from "../projects/diagnostics.ts";
import { requireAuthorizedProject } from "../projects/registry.ts";
import {
  assertExecAllowed,
  errorPayload,
  resolveToolCwd,
  ToolError,
  type ToolDef,
} from "./types.ts";

function idemHash(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export const diagnosticsTools: ToolDef[] = [
  {
    name: "diagnostics_run",
    title: "Run a registered project build or test command",
    description:
      "Run a build, test, lint, typecheck or format command detected for a registered project, then extract structured errors, warnings, source locations, codes, failed tests and totals. Uses the durable job engine and requires bridge.exec authorization; the command must already be listed in the project overview. Complete output remains available through job_get.",
    scope: "exec",
    readOnly: false,
    destructive: true,
    schema: {
      project: z.string().min(3).max(160),
      command: z.string().min(1).max(200).describe("Detected command name (for example build, test, lint) or its exact detected command string."),
      timeout_ms: z.number().int().min(1000).max(900_000).optional(),
      wait_ms: z.number().int().min(0).max(120_000).default(8000),
      idempotency_key: z.string().min(8).max(200).optional().describe("Optional stable retry key; the same project, command and key returns the original job."),
    },
    async handler(args, ctx) {
      const project = requireAuthorizedProject(ctx, String(args.project));
      const commands = project.snapshot?.commands ?? [];
      const requested = String(args.command);
      const detected = commands.find((item) => item.name === requested) ?? commands.find((item) => item.command === requested);
      if (!detected) {
        throw new ToolError(
          `command is not registered for this project; detected: ${commands.map((item) => item.name).join(", ") || "none"}`,
          "unsupported_operation",
        );
      }
      const workspace = project.workspace ?? undefined;
      let cwd = project.root;
      if (ctx.config.accessProfile === "workspace") {
        const workspaceConfig = workspace ? ctx.config.workspaces[workspace] : undefined;
        if (!workspaceConfig) throw new ToolError("project workspace is no longer configured", "forbidden");
        cwd = relative(workspaceConfig.path, project.root).replace(/\\/g, "/") || ".";
      }
      const target = resolveToolCwd(ctx, workspace ? { workspace, cwd } : { cwd });
      assertExecAllowed(ctx, target);
      const idemKey = typeof args.idempotency_key === "string"
        ? "diagnostics:" + idemHash(`${project.id}\0${detected.command}\0${args.idempotency_key}`)
        : undefined;
      const { job, deduplicated } = ctx.engine.create({
        workspace: target.label,
        command: detected.command,
        cwd: target.absolute,
        ownerAccess: target.ownerAccess,
        timeoutMs: args.timeout_ms as number | undefined,
        idemKey,
      });
      const waited = await ctx.engine.waitFor(job.id, Number(args.wait_ms ?? 8000));
      const page = ctx.engine.output(job.id, 0, 512 * 1024);
      const output = page.chunks.map((chunk) => chunk.data).join("");
      // A recovered job is terminal even when no exit code was saved. Preserve
      // its original receipt; partial output cannot establish the build result.
      const interrupted = waited.status === "interrupted"
        ? new ToolError("Diagnostics interrupted. Inspect job_get and reconcile effects before any new attempt.", "recovery_requires_reconciliation")
        : null;
      const completed = ["succeeded", "failed", "timed_out", "cancelled"].includes(waited.status);
      const diagnostics = completed ? parseDiagnostics(detected.command, output, waited.exitCode) : null;
      const errorLines = diagnostics?.errors.slice(0, 12).map((item) =>
        `${item.path ?? "(output)"}${item.line ? `:${item.line}${item.column ? `:${item.column}` : ""}` : ""}${item.code ? ` [${item.code}]` : ""} ${item.message}`,
      ) ?? [];
      const text = [
        `project ${project.name} [${project.id}]`,
        `command ${detected.name}: ${detected.command}`,
        `job ${job.id} status=${waited.status}${waited.exitCode !== null ? ` exit=${waited.exitCode}` : ""}${deduplicated ? " (deduplicated)" : ""}`,
        diagnostics ? `diagnostics: ${diagnostics.adapter}; errors=${diagnostics.errors.length} warnings=${diagnostics.warnings.length}`
          : interrupted?.message ?? "diagnostics pending: job has not completed",
        diagnostics && diagnostics.tests.total !== null ? `tests: ${diagnostics.tests.passed ?? "?"} passed, ${diagnostics.tests.failed ?? "?"} failed, ${diagnostics.tests.skipped ?? "?"} skipped` : "",
        errorLines.length ? "--- errors ---" : "",
        ...errorLines,
        page.hasMore || page.truncated ? `[output truncated in this response; use job_get { job_id: "${job.id}", since_seq: ${page.nextSeq} } for retained evidence]` : "",
      ].filter(Boolean).join("\n");
      return {
        text: text.slice(0, 12_000),
        structured: {
          project: { id: project.id, name: project.name, root: project.root },
          command: { name: detected.name, command: detected.command, source: detected.source, confidence: detected.confidence },
          job_id: job.id,
          status: waited.status,
          exit_code: waited.exitCode,
          deduplicated,
          duration_ms: waited.startedAt && waited.endedAt ? waited.endedAt - waited.startedAt : null,
          diagnostics,
          ...(interrupted ? { error: { ...errorPayload(interrupted), outcome: "unknown" } } : {}),
          output: {
            bytes: page.outputBytes,
            next_seq: page.nextSeq,
            has_more: page.hasMore,
            truncated: page.truncated,
            retained_evidence: { tool: "job_get", job_id: job.id },
          },
        },
        isError: interrupted !== null || waited.status === "failed" || waited.status === "timed_out",
      };
    },
  },
];
