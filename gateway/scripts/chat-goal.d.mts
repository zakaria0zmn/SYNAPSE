export type GoalRecord = {
  id: string;
  workspace: string;
  state: "active" | "paused" | "stopped" | "verified";
  revision: number;
  events: { kind: string; revision: number }[];
};
export function openGoals(filename: string): {
  run(op: string, data: Record<string, unknown>): GoalRecord;
  close(): void;
};
