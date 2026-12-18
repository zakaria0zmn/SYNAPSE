import { z } from "zod";
import type { Database } from "bun:sqlite";
import type { BridgeConfig } from "../config.ts";
import type { AuthService } from "../auth/types.ts";
import { fail, ok, normalizeToolError, ToolError, type ToolContext, type ToolDef } from "./types.ts";
import { VisualSessionManager, type VisualSessionStatus } from "../visual/sessions.ts";
import { readImageForMcp } from "../visual/image.ts";
import { classifyVisualOperation } from "../visual/classification.ts";

const managers = new WeakMap<Database, VisualSessionManager>();

export function startVisualRuntime(db:Database,config:BridgeConfig,auth:AuthService):VisualSessionManager|null{
  if(config.accessProfile!=="owner"||config.lab)return null;
  if(managers.has(db))throw new Error("Visual runtime already initialized");
  const current=new VisualSessionManager(db,config,{watchdog:{auth}});
  managers.set(db,current);
  return current;
}

function manager(ctx: ToolContext): VisualSessionManager {
  let current = managers.get(ctx.db);
  if (!current) {
    current = new VisualSessionManager(ctx.db, ctx.config);
    managers.set(ctx.db, current);
  }
  return current;
}

const sessionId = z.string().regex(/^vs_[a-f0-9]{24}$/, "Invalid visual session id");
const generation = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);
const capabilities = z.array(z.enum(["observe", "screenshot", "semantic_interact", "navigate"])).min(1).max(4);
const statuses = z.enum(["open", "closing", "closed", "revoked", "expired", "stale", "failed"]);
const target = z.object({
  kind: z.enum(["browser", "desktop"]),
  url: z.string().min(1).max(2048).optional(),
}).strict();

function compactSession(view: Awaited<ReturnType<VisualSessionManager["get"]>>): string {
  const temp = view.temp ? ` temp=${view.temp.files}/${view.temp.limit_files} files ${view.temp.bytes}/${view.temp.limit_bytes} B` : "";
  return `${view.id}:g${view.generation} ${view.status} ${view.target?.kind ?? "target-hidden"} caps=${view.capabilities.join(",") || "none"}${temp}${view.last_error ? ` error=${view.last_error}` : ""}`.slice(0, 12_000);
}

function sessionView(value: unknown): Awaited<ReturnType<VisualSessionManager["get"]>> {
  return value as Awaited<ReturnType<VisualSessionManager["get"]>>;
}

export const visualTools: ToolDef[] = [
  {
    name: "visual_session_open",
    title: "Open visual session",
    description: "Create a bounded owner-only visual session with explicit target and capability grants. This does not launch a browser or accept physical input.",
    scope: "write",
    readOnly: false,
    schema: {
      target,
      capabilities: capabilities.default(["observe"]),
      ttl_ms: z.number().int().min(1000).max(3_600_000).default(600_000),
      label: z.string().max(120).optional(),
    },
    async handler(args, ctx) {
      const view = await manager(ctx).open(ctx, {
        target: args.target as { kind: "browser" | "desktop"; url?: string },
        capabilities: args.capabilities as string[],
        ttl_ms: args.ttl_ms as number,
        label: args.label as string | undefined,
      });
      return ok({ session: view, classification: classifyVisualOperation("session_lifecycle") }, compactSession(view));
    },
  },
  {
    name: "visual_session_get",
    title: "Get visual session",
    description: "Return one visual session and optional bounded event history. Session references include a generation and become invalid after restart or worker replacement.",
    scope: "read",
    readOnly: true,
    schema: {
      session_id: sessionId,
      generation,
      include_events: z.boolean().default(false),
    },
    async handler(args, ctx) {
      const sessions = manager(ctx);
      const view = await sessions.get(ctx, args.session_id as string, args.generation as number);
      const events = args.include_events
        ? sessions.events(ctx, args.session_id as string, args.generation as number, 0, 20)
        : null;
      return ok({ session: view, ...(events ? { events } : {}) }, compactSession(view));
    },
  },
  {
    name: "visual_session_list",
    title: "List visual sessions",
    description: "List owner visual sessions with bounded pagination. Stale, expired and closed sessions remain visible as metadata but expose no target.",
    scope: "read",
    readOnly: true,
    schema: {
      status: statuses.optional(),
      limit: z.number().int().min(1).max(100).default(20),
      offset: z.number().int().min(0).max(1_000_000).default(0),
    },
    async handler(args, ctx) {
      const result = manager(ctx).list(ctx, {
        status: args.status as VisualSessionStatus | undefined,
        limit: args.limit as number,
        offset: args.offset as number,
      });
      const text = [`${result.total} visual sessions`, ...result.items.map(item => compactSession(sessionView(item)))];
      if (result.next_offset !== null) text.push(`next_offset=${result.next_offset}`);
      return ok({ sessions: result }, text.join("\n").slice(0, 12_000));
    },
  },
  {
    name: "visual_session_events",
    title: "Visual session events",
    description: "Read bounded monotonic visual session events after a sequence cursor.",
    scope: "read",
    readOnly: true,
    schema: {
      session_id: sessionId,
      generation,
      since_seq: z.number().int().min(0).default(0),
      limit: z.number().int().min(1).max(100).default(50),
    },
    async handler(args, ctx) {
      const result = manager(ctx).events(ctx, args.session_id as string, args.generation as number, args.since_seq as number, args.limit as number);
      return ok({ events: result }, `${result.session_id} events=${result.items.length} next_seq=${result.next_seq}${result.has_more ? " has_more" : ""}`);
    },
  },
  {
    name: "visual_session_close",
    title: "Close visual session",
    description: "Close or revoke a visual session and clean its owned temporary directory. Idempotent; requires explicit confirmation.",
    scope: "write",
    readOnly: false,
    destructive: true,
    schema: {
      session_id: sessionId,
      generation,
      confirm: z.literal(true),
      revoke: z.boolean().default(false),
    },
    async handler(args, ctx) {
      try {
        const view = await manager(ctx).close(ctx, args.session_id as string, args.generation as number, Boolean(args.revoke));
        return ok({ session: view, classification: classifyVisualOperation("session_lifecycle") }, compactSession(view));
      } catch (error) {
        if (error instanceof ToolError) return fail(error.message, error.code, { session_id: args.session_id });
        throw error;
      }
    },
  },
  {
    name: "visual_image_read",
    title: "Read image for native MCP transport",
    description: "Read one bounded PNG, JPEG, GIF or WebP as a native MCP image content block. Rejects SVG, protected files, changed files and oversized payloads.",
    scope: "read",
    readOnly: true,
    schema: {
      workspace: z.string().min(1).max(120).optional(),
      cwd: z.string().min(1).max(4096).optional(),
      path: z.string().min(1).max(4096),
      max_bytes: z.number().int().min(1).max(8 * 1024 * 1024).default(4 * 1024 * 1024),
      session_id: sessionId.optional(),
      session_generation: generation.optional(),
    },
    async handler(args, ctx) {
      if (Boolean(args.session_id) !== Boolean(args.session_generation)) {
        throw new ToolError("session_id and session_generation must be provided together", "invalid_arguments");
      }
      return readImageForMcp(ctx, args.path as string, {
        maxBytes: args.max_bytes as number,
        workspace: args.workspace as string | undefined,
        cwd: args.cwd as string | undefined,
        ...(args.session_id ? {
          session: {
            id: args.session_id as string,
            generation: args.session_generation as number,
            manager: manager(ctx),
          },
        } : {}),
      });
    },
  },
];

export const workspaceImageReadTool: ToolDef = {
  name: "workspace_image_read",
  title: "Read workspace image for native MCP transport",
  description: "Read one bounded PNG, JPEG, GIF or WebP inside a named workspace as a native MCP image content block. Rejects absolute paths, escapes, SVG, protected files, linked files and oversized payloads.",
  scope: "read",
  readOnly: true,
  schema: {
    workspace: z.string().min(1).max(120),
    cwd: z.string().min(1).max(4096).optional(),
    path: z.string().min(1).max(4096),
    max_bytes: z.number().int().min(1).max(4 * 1024 * 1024).default(2 * 1024 * 1024),
  },
  async handler(args, ctx) {
    try {
      return await readImageForMcp(ctx, args.path as string, {
        maxBytes: args.max_bytes as number,
        workspace: args.workspace as string,
        cwd: args.cwd as string | undefined,
      });
    } catch (error) {
      // Native filesystem errors often contain a full host path. Preserve their
      // stable code, not the host-specific diagnostic, on this workspace route.
      const { code } = normalizeToolError(error);
      return fail("Workspace image could not be read", code);
    }
  },
};
