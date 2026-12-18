import { z } from "zod";
import type { WorkflowStatus } from "../workflows/spec.ts";
import { fail, ok, ToolError, type ToolContext, type ToolDef } from "./types.ts";

function coordinator(ctx: ToolContext) {
  if (!ctx.workflows) throw new ToolError("Workflow coordinator is unavailable", "workflow_unavailable");
  return ctx.workflows;
}

const MAX_STRUCTURED_BYTES = 128 * 1024;
const MAX_TEXT_BYTES = 48 * 1024;

function encodedBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value));
}

function capText(text: string): string {
  if (Buffer.byteLength(text) <= MAX_TEXT_BYTES) return text;
  let out = "";
  let bytes = 0;
  for (const char of text) {
    const size = Buffer.byteLength(char);
    if (bytes + size > MAX_TEXT_BYTES - 80) break;
    out += char;
    bytes += size;
  }
  return `${out}\n[truncated: output exceeds ${MAX_TEXT_BYTES} bytes]`;
}

/**
 * Caps the serialized view without dropping operation identity or integrity evidence.
 * Large result/event detail is replaced by an explicit omission marker.
 */
function boundWorkflow<T extends Record<string, any>>(value: T): T {
  // Only these top-level step/event fields are changed; avoid cloning large
  // nested payloads and repeatedly encoding the entire response for each omission.
  if (!value.workflow || encodedBytes(value) <= MAX_STRUCTURED_BYTES) return value;
  const workflow: Record<string, any> = {...value.workflow};
  const steps: Array<Record<string,any>> = (workflow.step_detail ?? []).map((s:Record<string,any>)=>({...s}));
  const events: Array<Record<string,any>> = (workflow.events ?? []).map((e:Record<string,any>)=>({...e}));
  workflow.step_detail=steps;
  workflow.events=events;
  const copy={...value,workflow} as T;
  const marker={omitted:true,reason:"aggregate_response_limit"};
  // Reserve the maximum omission metadata up front so adding it cannot
  // accidentally overflow the final response budget.
  workflow.truncated=true;
  workflow.omitted_step_ids=steps.map(s=>String(s.id));
  workflow.omitted_event_seqs=events.map(e=>Number(e.seq));
  let size=encodedBytes(copy);
  const candidates=[
    ...steps.map(item=>({kind:"step" as const,item,size:encodedBytes(item)})),
    ...events.map(item=>({kind:"event" as const,item,size:encodedBytes(item)})),
  ].sort((a,b)=>b.size-a.size);
  const omittedSteps:string[]=[],omittedEvents:number[]=[];
  for(const candidate of candidates){
    if(size<=MAX_STRUCTURED_BYTES)break;
    const item=candidate.item;
    const replacement=candidate.kind==="step"?{
      ...item,result:item.result==null?null:marker,
      error:item.error&&typeof item.error==="object"?{code:item.error.code??"error",outcome:item.error.outcome,outcome_unknown:item.error.outcome_unknown,retryable:item.error.retryable,omitted:true,reason:"aggregate_response_limit"}:null,
    }:{...item,detail:{...marker,verification:item.detail?.verification,verified:item.detail?.verified,job_id:item.detail?.job_id,code:item.detail?.code,outcome:item.detail?.outcome}};
    const saving=candidate.size-encodedBytes(replacement);
    if(saving<=0)continue;
    Object.assign(item,replacement);
    size-=saving;
    if(candidate.kind==="step")omittedSteps.push(String(item.id));else omittedEvents.push(Number(item.seq));
  }
  workflow.omitted_step_ids=omittedSteps;
  workflow.omitted_event_seqs=omittedEvents;
  if(encodedBytes(copy)>MAX_STRUCTURED_BYTES)throw new ToolError("Workflow identity metadata exceeds response budget","workflow_state_invalid");
  return copy;
}

function boundEvents(value: Record<string, any>): Record<string, any> {
  if(encodedBytes(value)<=MAX_STRUCTURED_BYTES)return value;
  const items:Array<Record<string,any>>=(value.events?.items??[]).map((e:Record<string,any>)=>({...e}));
  const copy={...value,events:{...value.events,items,truncated:true,omitted_seqs:items.map(e=>Number(e.seq))}};
  let size=encodedBytes(copy);
  const omitted:number[]=[];
  for(const {item,bytes} of items.map(item=>({item,bytes:encodedBytes(item)})).sort((a,b)=>b.bytes-a.bytes)){
    if(size<=MAX_STRUCTURED_BYTES)break;
    const replacement={...item,detail:{omitted:true,reason:"aggregate_response_limit",verification:item.detail?.verification,verified:item.detail?.verified,job_id:item.detail?.job_id,code:item.detail?.code,outcome:item.detail?.outcome}};
    const saving=bytes-encodedBytes(replacement);
    if(saving<=0)continue;
    Object.assign(item,replacement);size-=saving;omitted.push(Number(item.seq));
  }
  copy.events.omitted_seqs=omitted;
  if(encodedBytes(copy)>MAX_STRUCTURED_BYTES)throw new ToolError("Workflow event metadata exceeds response budget","workflow_state_invalid");
  return copy;
}

function compactWorkflow(view: ReturnType<NonNullable<ToolContext["workflows"]>["get"]>): string {
  const steps = view.step_detail
    .map(step => `${step.id}:${step.status}${step.job_id ? ` job=${step.job_id}` : ""}`)
    .join(" ");
  const recovery = view.recovery.length ? ` recovery=${view.recovery.join(",")}` : "";
  return `${view.id} ${view.status} steps=${view.steps.succeeded}/${view.steps.total} running=${view.steps.running} failed=${view.steps.failed} pending=${view.steps.pending}${recovery}\n${steps}`.slice(0, 12_000);
}

function compactList(result: { items: Array<{ id: string; status: string; display_name: string; created_at: string | null }>; total: number; next_offset: number | null }): string {
  const lines = result.items.map(item => `${item.id} ${item.status} ${item.display_name} ${item.created_at}`);
  if (result.next_offset !== null) lines.push(`next_offset=${result.next_offset}`);
  return `${result.total} workflows\n${lines.join("\n")}`.slice(0, 12_000);
}

const workflowId = z.string().regex(/^wf_[a-f0-9]{32}$/, "Invalid workflow id");

export const workflowTools: ToolDef[] = [
  {
    name: "workflow_validate",
    title: "Validate workflow",
    description: "Validate a versioned dependency graph without persisting or executing it. Owner-only. Reports structural validity separately from execution.",
    scope: "read",
    readOnly: true,
    schema: {
      definition: z.record(z.string(), z.unknown()),
    },
    async handler(args, ctx) {
      const workflows = coordinator(ctx);
      await workflows.assertActive(ctx, "bridge.read");
      const result = workflows.validate(ctx, args.definition);
      const text = result.valid
        ? `valid workflow fingerprint=${result.value!.fingerprint.slice(0, 16)}… steps=${result.value!.definition.steps.length} (not executed)`
        : `invalid workflow\n${result.errors.map(error => `- ${error.step_id ? error.step_id + ": " : ""}${error.code}: ${error.message}`).join("\n")}`;
      return { text: capText(text), structured: { ...result, executed: false } };
    },
  },
  {
    name: "workflow_submit",
    title: "Submit workflow",
    description: "Persist and start a validated owner-only dependency graph. The idempotency key binds to one immutable definition fingerprint.",
    scope: "write",
    readOnly: false,
    schema: {
      definition: z.record(z.string(), z.unknown()),
      idempotency_key: z.string().min(8).max(200),
    },
    async handler(args, ctx) {
      const workflows = coordinator(ctx);
      await workflows.assertActive(ctx, "bridge.write");
      const result = workflows.submit(ctx, args.definition, args.idempotency_key as string);
      return ok(
        boundWorkflow({ workflow: result, deduplicated: result.deduplicated }),
        capText(`${result.id} ${result.status}${result.deduplicated ? " deduplicated" : ""} steps=${result.steps.total}\n${compactWorkflow(result)}`),
      );
    },
  },
  {
    name: "workflow_get",
    title: "Get workflow",
    description: "Return compact workflow state, step evidence, recent events and recovery requirements. Revalidates current authorization.",
    scope: "read",
    readOnly: true,
    schema: {
      workflow_id: workflowId,
      include_events: z.boolean().default(true),
    },
    async handler(args, ctx) {
      const workflows = coordinator(ctx);
      await workflows.assertActive(ctx, "bridge.read");
      const view = workflows.get(ctx, args.workflow_id as string);
      if (!args.include_events) view.events = [];
      return ok(boundWorkflow({ workflow: view }), capText(compactWorkflow(view)));
    },
  },
  {
    name: "workflow_list",
    title: "List workflows",
    description: "List workflows owned by the authenticated principal with bounded pagination.",
    scope: "read",
    readOnly: true,
    schema: {
      status: z.enum(["pending", "running", "cancelling", "succeeded", "failed", "cancelled", "interrupted"]).optional(),
      limit: z.number().int().min(1).max(100).default(20),
      offset: z.number().int().min(0).max(1_000_000).default(0),
    },
    async handler(args, ctx) {
      const workflows = coordinator(ctx);
      await workflows.assertActive(ctx, "bridge.read");
      const result = workflows.list(ctx, {
        status: args.status as WorkflowStatus | undefined,
        limit: args.limit as number,
        offset: args.offset as number,
      });
      return ok({ workflows: result }, capText(compactList(result)));
    },
  },
  {
    name: "workflow_events",
    title: "Workflow events",
    description: "Read bounded monotonic workflow events after a sequence cursor. Revalidates current authorization.",
    scope: "read",
    readOnly: true,
    schema: {
      workflow_id: workflowId,
      since_seq: z.number().int().min(0).default(0),
      limit: z.number().int().min(1).max(500).default(100),
    },
    async handler(args, ctx) {
      const workflows = coordinator(ctx);
      await workflows.assertActive(ctx, "bridge.read");
      const result = workflows.events(ctx, args.workflow_id as string, args.since_seq as number, args.limit as number);
      return ok(boundEvents({ events: result }), capText(`${result.workflow_id} events=${result.items.length} next_seq=${result.next_seq}${result.has_more ? " has_more" : ""}`));
    },
  },
  {
    name: "workflow_cancel",
    title: "Cancel workflow",
    description: "Stop admitting new steps and cancel only jobs owned by this workflow. Idempotent; preserves completed results and evidence. Confirm required.",
    scope: "write",
    readOnly: false,
    destructive: true,
    schema: {
      workflow_id: workflowId,
      confirm: z.literal(true),
    },
    async handler(args, ctx) {
      const workflows = coordinator(ctx);
      await workflows.assertActive(ctx, "bridge.write");
      const view = await workflows.cancel(ctx, args.workflow_id as string);
      return ok(boundWorkflow({ workflow: view }), capText(compactWorkflow(view)));
    },
  },
  {
    name: "workflow_resume",
    title: "Resume workflow",
    description: "Conservatively resume an interrupted workflow. Refuses uncertain mutating steps until reconciliation; queued jobs are adopted, read-only interrupted steps may restart.",
    scope: "write",
    readOnly: false,
    schema: {
      workflow_id: workflowId,
    },
    async handler(args, ctx) {
      try {
        const workflows = coordinator(ctx);
        await workflows.assertActive(ctx, "bridge.write");
        const view = await workflows.resume(ctx, args.workflow_id as string);
        return ok(boundWorkflow({ workflow: view }), capText(compactWorkflow(view)));
      } catch (error) {
        if (error instanceof ToolError) {
          return fail(error.message, error.code, { workflow_id: args.workflow_id });
        }
        throw error;
      }
    },
  },
];
