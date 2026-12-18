import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { z } from "zod";
import { GoalStateError, withGoalStore } from "../jobs/goal-state.ts";
import { ok, ToolError, type ToolDef } from "./types.ts";

const goalId = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/);
const revision = z.number().int().positive();

function stateError(error: unknown): never {
  if (error instanceof GoalStateError) throw new ToolError(error.message, error.code);
  throw error;
}

export const goalTools: ToolDef[] = [
  {
    name: "goal_exec",
    title: "Run a goal-owned command",
    description: "Run one command in the active managed Goal workspace, with a stable retry key. Only jobs started through goal_exec belong to Goal Stop.",
    scope: "exec",
    readOnly: false,
    destructive: true,
    schema: {
      goal_id: goalId,
      revision,
      command: z.string().min(1),
      idempotency_key: z.string().min(8).max(160),
      timeout_ms: z.number().int().min(1000).max(900_000).optional(),
    },
    async handler(args, ctx) {
      const id = String(args.goal_id);
      const subject = ctx.principal.sub;
      const cmd = String(args.command);
      const key = "goal:" + createHash("sha256").update(JSON.stringify([id, subject, args.idempotency_key])).digest("hex");
      try {
        return withGoalStore(ctx.config.dataDir, run => {
          const goal = run("status", { id });
          if (ctx.engine.goalBoundToOtherSubject(id, subject)) {
            throw new ToolError("Goal jobs belong to a different authenticated principal.", "goal_owner_mismatch");
          }
          const prior = ctx.engine.goalJobForKey(id, subject, key);
          if (prior) {
            if (prior.command !== cmd || prior.meta?.requestedTimeout !== (args.timeout_ms ?? null)) {
              throw new ToolError("Goal key was used for a different command.", "idempotency_conflict");
            }
            return ok({ job_id: prior.id, status: prior.status, deduplicated: true });
          }
          if (goal.revision !== Number(args.revision)) throw new ToolError("Goal revision changed; reload status.", "goal_revision_changed");
          if (goal.state !== "active") throw new ToolError("Goal is not active.", "goal_not_active");
          if (realpathSync(goal.workspace) !== goal.workspace) throw new ToolError("Goal workspace identity changed.", "goal_workspace_changed");
          if (ctx.engine.goalJobs(id, subject, true).length) throw new ToolError("Goal already has an in-flight job.", "goal_job_active");
          const created = ctx.engine.create({
            workspace: "@owner", cwd: goal.workspace, command: cmd, ownerAccess: true,
            timeoutMs: args.timeout_ms as number | undefined, idemKey: key,
            meta: { managedGoalId: id, managedGoalSubject: subject, managedGoalRevision: goal.revision, requestedTimeout: args.timeout_ms ?? null },
          });
          // The engine deduplicates by workspace and key. Refuse to associate a
          // pre-existing job that was not actually created by this Goal.
          if (created.deduplicated) throw new ToolError("Goal job key collides with an unrelated job.", "idempotency_conflict");
          return ok({ job_id: created.job.id, status: created.job.status, deduplicated: false });
        });
      } catch (error) { stateError(error); }
    },
  },
  {
    name: "goal_stop",
    title: "Stop a goal and cancel its jobs",
    description: "Stop one managed Goal and cancel only its linked queued or running Windows jobs. An interrupted job's outcome may remain unknown.",
    scope: "exec",
    readOnly: false,
    destructive: true,
    schema: { goal_id: goalId, revision },
    async handler(args, ctx) {
      const id = String(args.goal_id);
      const expected = Number(args.revision);
      const subject = ctx.principal.sub;
      try {
        const goal = withGoalStore(ctx.config.dataDir, run => {
          const current = run("status", { id });
          if (ctx.engine.goalBoundToOtherSubject(id, subject)) {
            throw new ToolError("Goal jobs belong to a different authenticated principal.", "goal_owner_mismatch");
          }
          if (current.state === "stopped" && current.revision === expected + 1 && current.events.at(-1)?.kind === "stop") {
            return current;
          }
          if (current.revision !== expected) throw new ToolError("Goal revision changed; reload status.", "goal_revision_changed");
          if (current.state === "verified") throw new ToolError("A verified Goal is already terminal.", "goal_not_active");
          if (current.state === "stopped") return current;
          return run("stop", { id, revision: expected });
        });
        // Close admission before cancellation. A repeated Stop reconciles the
        // same saved Goal without creating a second stop event.
        const jobs = ctx.engine.goalJobs(id, subject).map(job => {
          const after = job.status === "queued" || job.status === "running" ? ctx.engine.cancel(job.id) : job;
          return { job_id: after.id, status: after.status, outcome_unknown: after.status === "interrupted" };
        });
        return ok({ goal_id: id, state: goal.state, revision: goal.revision, jobs });
      } catch (error) { stateError(error); }
    },
  },
];
