import { existsSync } from "node:fs";
import { join } from "node:path";
import { openGoals, type GoalRecord } from "../../scripts/chat-goal.mjs";

export class GoalStateError extends Error {
  constructor(message: string, readonly code: string) { super(message); }
}

export function withGoalStore<T>(dataDir: string, use: (run: (op: string, data: Record<string, unknown>) => GoalRecord) => T): T {
  const path = join(dataDir, "chat-goals.db");
  if (!existsSync(path)) throw new GoalStateError("No managed Goal store is configured in this gateway data directory.", "goal_store_unavailable");
  const store = openGoals(path);
  try {
    return use((op, data) => {
      try { return store.run(op, data); }
      catch (error) {
        if (error instanceof Error && error.message === "Goal not found.") {
          throw new GoalStateError(error.message, "goal_not_found");
        }
        if (error instanceof Error && error.message.startsWith("Goal revision changed")) {
          throw new GoalStateError(error.message, "goal_revision_changed");
        }
        throw error;
      }
    });
  } finally { store.close(); }
}

export function goalAllowsJob(dataDir: string, goalId: string, revision: number): boolean {
  try { return withGoalStore(dataDir, run => { const goal = run("status", { id: goalId }); return goal.state === "active" && goal.revision === revision; }); }
  catch { return false; }
}
