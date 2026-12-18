import { z } from "zod";
import { nextCounter, readCounter } from "../db.ts";
import { ok, ToolError, type ToolDef } from "./types.ts";

/**
 * Phase 0 "Local Bridge Lab" surface: four harmless tools used to prove that a
 * ChatGPT Site / personal plugin can reach this gateway and that results round-trip.
 */

function record(ctx: Parameters<ToolDef["handler"]>[1], tool: string, args: unknown, preview: string, started: number): void {
  try {
    ctx.db.run(
      "INSERT INTO lab_invocations (ts, tool, args_json, result_preview, ok, duration_ms, remote) VALUES (?, ?, ?, ?, 1, ?, ?)",
      [Date.now(), tool, JSON.stringify(args).slice(0, 2000), preview.slice(0, 2000), Date.now() - started, ctx.remote ?? null],
    );
  } catch {
    /* ignore */
  }
}

export const labTools: ToolDef[] = [
  {
    name: "ping",
    title: "Ping",
    description: "Return a static success response with the server time. Used to verify connectivity.",
    scope: "read",
    readOnly: true,
    schema: {},
    async handler(_args, ctx) {
      const started = Date.now();
      const structured = {
        ok: true,
        service: "local-bridge-lab",
        message: "pong",
        server_time: new Date().toISOString(),
        principal: ctx.principal.sub,
      };
      record(ctx, "ping", {}, JSON.stringify(structured), started);
      return ok(structured);
    },
  },
  {
    name: "echo",
    title: "Echo",
    description: "Return the supplied string unchanged. Maximum 1024 characters.",
    scope: "read",
    readOnly: true,
    schema: { text: z.string().max(1024) },
    async handler(args, ctx) {
      const started = Date.now();
      const text = String(args.text ?? "");
      if (text.length > 1024) throw new ToolError("text exceeds 1024 characters", "too_long");
      const structured = { ok: true, text, length: text.length };
      record(ctx, "echo", args, text.slice(0, 200), started);
      return ok(structured);
    },
  },
  {
    name: "get_counter",
    title: "Read test counter",
    description: "Read the persistent test counter value.",
    scope: "read",
    readOnly: true,
    schema: {},
    async handler(_args, ctx) {
      const started = Date.now();
      const value = readCounter(ctx.db, "lab_counter");
      const structured = { ok: true, counter: value };
      record(ctx, "get_counter", {}, JSON.stringify(structured), started);
      return ok(structured);
    },
  },
  {
    name: "increment_counter",
    title: "Increment test counter",
    description: "Increment the persistent test counter by one and return the new value.",
    scope: "write",
    readOnly: false,
    schema: {},
    async handler(_args, ctx) {
      const started = Date.now();
      const value = nextCounter(ctx.db, "lab_counter");
      const structured = { ok: true, counter: value };
      record(ctx, "increment_counter", {}, JSON.stringify(structured), started);
      return ok(structured);
    },
  },
];

export function labInvocationCount(db: Parameters<typeof readCounter>[0]): number {
  const row = db.query("SELECT COUNT(*) AS c FROM lab_invocations").get() as { c: number };
  return row.c;
}
