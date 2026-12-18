import { types } from "node:util";
import { z } from "zod";
import type { VisualWorkerSupervisor } from "./supervisor.ts";
import { ToolError } from "../tools/types.ts";

// Internal owned fixtures only. No raw URLs or selectors cross the action
// boundary. The worker never falls back to an unrestricted network request.
export const ACTION_START = "http://127.0.0.1:59461/__synapse_browser_v1/overview";
export const ACTION_REVIEW = "http://127.0.0.1:59461/__synapse_browser_v1/review";
export const ACTION_METHOD = "browser_action";

export function browserFixturePages(overview:string){
  const match=typeof overview==="string" && /^http:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})\/__synapse_browser_v1\/overview$/.exec(overview);
  if(!match || Number(match[1])>65535 || new URL(overview).href!==overview)
    throw new ToolError("Invalid owned browser fixture origin","forbidden");
  const host="127.0.0.1:"+match[1];
  return {host,overview,review:"http://"+host+"/__synapse_browser_v1/review"};
}

// Trusted local composition only. The adapter calls this after consuming the
// allocator's one-use claim, before admitting that exact supervisor. No route,
// request option, worker message or caller-controlled target can add an entry.
const dynamicFixtures=new WeakMap<VisualWorkerSupervisor,string>();
export function bindDynamicBrowserWorker(worker:VisualWorkerSupervisor,overview:string){
  browserFixturePages(overview);
  if(overview===ACTION_START || worker.status!=="idle" || dynamicFixtures.has(worker))
    throw new ToolError("Invalid dynamic browser launch binding","forbidden");
  dynamicFixtures.set(worker,overview);
}
export function dynamicBrowserWorkerTarget(worker:VisualWorkerSupervisor){
  return dynamicFixtures.get(worker);
}

const revision = z.number().int().positive().max(Number.MAX_SAFE_INTEGER - 1);
const pages = z.enum(["overview", "review"]);
const ref = z.string().length(32).regex(/^[0-9a-f]{32}$/);
const fields = { expected_revision:revision, ref };
const actionSchema = z.discriminatedUnion("op", [
  z.object({ ...fields, op:z.literal("navigate") }).strict(),
  z.object({ ...fields, op:z.literal("click") }).strict(),
  z.object({ ...fields, op:z.literal("choose") }).strict(),
  z.object({ ...fields, op:z.literal("fill"),
    text:z.string().max(128).refine(s => s.isWellFormed() && !/[\x00-\x1f\x7f]/.test(s) && Buffer.byteLength(s) <= 256) }).strict(),
  z.object({ ...fields, op:z.literal("scroll") }).strict(),
]);
export type BrowserAction = z.infer<typeof actionSchema>;

// Only observed, explicit controls in the two owned documents have handles.
// Labels are bounded untrusted data; they never double as action parameters.
const label = { ref, name:z.string().min(1).max(64).refine(s =>
  s.trim() === s && s.isWellFormed() && !/[\x00-\x1f\x7f]/.test(s) && Buffer.byteLength(s) <= 128) };
const referenceSchema = z.discriminatedUnion("op", [
  z.object({ ...label, role:z.literal("link"), op:z.literal("navigate"), destination:pages }).strict(),
  z.object({ ...label, role:z.literal("checkbox"), op:z.literal("click"), checked:z.boolean() }).strict(),
  z.object({ ...label, role:z.literal("radio"), op:z.literal("choose"), checked:z.boolean() }).strict(),
  z.object({ ...label, role:z.literal("textbox"), op:z.literal("fill") }).strict(),
  z.object({ ...label, role:z.literal("heading"), op:z.literal("scroll") }).strict(),
]);
export type BrowserReference = Readonly<z.infer<typeof referenceSchema>>;

const verified = { status:z.literal("verified"), revision:z.number().int().positive(), ref };
const receiptSchema = z.discriminatedUnion("op", [
  z.object({ ...verified, op:z.literal("navigate"), destination:pages }).strict(),
  z.object({ ...verified, op:z.literal("click"), previous:z.boolean(), checked:z.boolean() }).strict(),
  z.object({ ...verified, op:z.literal("choose"), previous:z.boolean(), selected_only:z.literal(true) }).strict(),
  z.object({ ...verified, op:z.literal("fill"), matched:z.literal(true), bytes:z.number().int().min(0).max(256) }).strict(),
  z.object({ ...verified, op:z.literal("scroll"), visible:z.literal(true) }).strict(),
]);
export type BrowserActionReceipt = z.infer<typeof receiptSchema>;

// Copy a small flat record before any await or validation. In-process callers
// cannot smuggle changes through accessors, inherited keys, proxies or toJSON.
function dataRecord(value:unknown):Record<string, unknown> | null {
  if (!value || typeof value !== "object" || types.isProxy(value) || Array.isArray(value)) return null;
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return null;
  const keys = Reflect.ownKeys(value);
  if (keys.length > 6) return null;
  const copy:Record<string,unknown> = Object.create(null);
  for (const key of keys) {
    if (typeof key !== "string" || key === "__proto__" || key.length > 32) return null;
    const d = Object.getOwnPropertyDescriptor(value,key);
    if (!d?.enumerable || !Object.hasOwn(d,"value") ||
        !["string","number","boolean"].includes(typeof d.value) ||
        (typeof d.value === "string" && d.value.length > 128)) return null;
    copy[key] = d.value;
  }
  return copy;
}

export function checkedBrowserAction(value:unknown):BrowserAction {
  const parsed = actionSchema.safeParse(dataRecord(value));
  if (!parsed.success) throw new ToolError("Invalid browser action","invalid_arguments");
  return Object.freeze(parsed.data);
}

export function checkedBrowserReferences(value:unknown,url:string,truncated:boolean,approved=ACTION_START):readonly BrowserReference[] {
  const {overview,review}=browserFixturePages(approved);
  const invalid=()=>new ToolError("Invalid browser references","worker_protocol_error");
  if((url!==overview && url!==review) || !Array.isArray(value) ||
      types.isProxy(value) || value.length>8 || (truncated && value.length>0))throw invalid();
  const references:BrowserReference[]=[];
  for(let i=0;i<value.length;i++){
    const item=Object.getOwnPropertyDescriptor(value,i);
    const r=referenceSchema.safeParse(dataRecord(item?.value)).data;
    if(!r || references.some(v=>v.ref===r.ref || (v.role===r.role && v.name===r.name)) ||
        (r.op==="navigate" && r.destination!==(url===overview ? "review" : "overview")))throw invalid();
    references.push(Object.freeze(r));
  }
  // The opt-in review layout contains exactly one two-way display choice.
  const radios=references.filter(r=>r.op==="choose");
  if(radios.length && (url!==review || radios.length!==2 ||
      radios[0]!.checked===radios[1]!.checked))throw invalid();
  return Object.freeze(references);
}

export function checkedActionReceipt(action:BrowserAction, value:unknown, observed:BrowserReference):BrowserActionReceipt {
  const result = receiptSchema.safeParse(dataRecord(value)).data;
  if (result && result.revision === action.expected_revision + 1 &&
      result.ref === action.ref && result.ref===observed.ref && result.op===observed.op && result.op===action.op) {
    switch (result.op) {
      case "navigate": if (observed.op==="navigate" && observed.destination===result.destination) return result; break;
      case "click": if (observed.op==="click" && observed.checked===result.previous && result.previous!==result.checked) return result; break;
      case "choose": if (observed.op==="choose" && observed.checked===result.previous) return result; break;
      case "fill": if (action.op==="fill" && Buffer.byteLength(action.text)===result.bytes) return result; break;
      case "scroll": return result;
    }
  }
  throw new ToolError("Browser action outcome is unknown; do not replay","input_outcome_unknown");
}
