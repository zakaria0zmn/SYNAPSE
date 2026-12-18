import { randomBytes, randomUUID } from "node:crypto";
import {lstat} from "node:fs/promises";
import type { Database } from "bun:sqlite";
import type { Principal,AuthService } from "../auth/types.ts";
import type { BridgeConfig } from "../config.ts";
import { ToolError, type ToolContext } from "../tools/types.ts";
import { VisualTempStore, type VisualTempUsage } from "./temp-store.ts";
import { nativeCleanupIntent, reserveNamespace, samePin, storagePin } from "./native-cleanup.ts";
import type { VisualWorkerSupervisor } from "./supervisor.ts";
import { ACTION_METHOD, ACTION_START, browserFixturePages, dynamicBrowserWorkerTarget, checkedBrowserAction, checkedActionReceipt, checkedBrowserReferences,
  type BrowserAction, type BrowserActionReceipt, type BrowserReference } from "./browser-actions.ts";

export type VisualSessionStatus = "open" | "closing" | "closed" | "revoked" | "expired" | "stale" | "failed";
export type VisualTargetKind = "browser" | "desktop";
export const VISUAL_CAPABILITIES = ["observe", "screenshot", "semantic_interact", "navigate"] as const;
export type VisualCapability = typeof VISUAL_CAPABILITIES[number];

export interface VisualTarget {
  kind: VisualTargetKind;
  url?: string;
}

export interface VisualSessionView {
  id: string;
  generation: number;
  status: VisualSessionStatus;
  label: string | null;
  target: VisualTarget | null;
  capabilities: VisualCapability[];
  gateway_id: string | null;
  worker_id: string | null;
  worker_pid: number | null;
  created_at: string;
  expires_at: string;
  closed_at: string | null;
  temp: VisualTempUsage | null;
  last_error: string | null;
}

interface VisualSessionRow {
  id: string;
  owner_sub: string;
  access_profile: string;
  generation: number;
  gateway_id: string | null;
  worker_id: string | null;
  worker_pid: number | null;
  capabilities_json: string;
  target_json: string;
  label: string | null;
  status: VisualSessionStatus;
  created_at: number;
  expires_at: number;
  closed_at: number | null;
  revoked_at: number | null;
  last_error: string | null;
}

// Internal lease contract only. A backend must supply independently verified tree
// termination before its session-owned files can be removed. The current public
// metadata tools do not launch or bind graphical workers.
type BoundIdentity = Readonly<{worker_id:string;generation:number;pid:number}>;
interface WorkerBinding {
  hostId:string;
  worker:VisualWorkerSupervisor;
  identity:BoundIdentity;
  verifyTreeStopped:(identity:BoundIdentity)=>Promise<boolean>;
  release?:Promise<void>;
}
const bindingsByDb=new WeakMap<Database,Map<string,WorkerBinding>>();
interface NativeLaunch {
  session_id:string;
  session_generation:number;
  gateway_id:string;
  token:string;
  state:"admitted"|"verified";
  admitted_at:number;
  verified_at:number|null;
  cleaned_at:number|null;
  checked_at:number|null;
}
const cleanupByDb=new WeakMap<Database,Map<string,Promise<boolean>>>();
const nativeStartsByDb=new WeakMap<Database,Map<string,VisualWorkerSupervisor>>();
const SESSION_ID = /^vs_[a-f0-9]{24}$/;
const HOST_ID = `host:${process.pid}:${randomUUID()}`;
const DEFAULT_TTL_MS = 10 * 60_000;
const MAX_TTL_MS = 60 * 60_000;

// Structural evidence only, never authority to delete a directory. Require
// exactly the native events written by this manager, in the right order.
// A legacy launch with no admission event stays occupied; do not backfill it.
type EvidenceStage="admitted"|"verified"|"completed";
export const NATIVE_EVIDENCE = `SELECT l.session_id,l.gateway_id,l.checked_at,l.admitted_at,s.status,s.expires_at,
    CASE WHEN l.cleaned_at IS NOT NULL THEN 'completed' ELSE l.state END AS stage
  FROM visual_native_launches l
  JOIN visual_sessions s ON s.id=l.session_id AND s.generation=l.session_generation AND s.gateway_id=l.gateway_id
  JOIN visual_session_events a ON a.session_id=l.session_id AND a.kind='session.native_launch_admitted'
  LEFT JOIN visual_session_events v ON v.session_id=l.session_id AND v.kind='session.native_tree_verified'
  LEFT JOIN visual_session_events c ON c.session_id=l.session_id AND c.kind='session.native_cleanup_completed'
  WHERE typeof(s.id)='text' AND length(s.id)=27 AND length(CAST(s.id AS BLOB))=27
    AND substr(s.id,1,3)='vs_' AND substr(s.id,4) NOT GLOB '*[^0-9a-f]*'
    AND s.access_profile='owner' AND typeof(s.owner_sub)='text' AND length(s.owner_sub) BETWEEN 1 AND 1024
    AND instr(s.owner_sub,char(0))=0 AND typeof(s.gateway_id)='text' AND length(s.gateway_id)>0
    AND instr(s.gateway_id,char(0))=0 AND typeof(s.generation)='integer' AND s.generation BETWEEN 1 AND 9007199254740991
    AND s.status IN ('open','closed','revoked','expired','stale','failed')
    AND typeof(l.token)='text' AND length(l.token)=32 AND length(CAST(l.token AS BLOB))=32
    AND l.token NOT GLOB '*[^0-9a-f]*'
    AND typeof(s.created_at)='integer' AND typeof(s.expires_at)='integer' AND typeof(l.admitted_at)='integer'
    AND s.created_at>=0 AND s.created_at<=l.admitted_at AND l.admitted_at<s.expires_at
    AND typeof(a.seq)='integer' AND a.seq>0 AND a.detail_json='{}'
    AND typeof(a.created_at)='integer' AND a.created_at>=l.admitted_at AND a.created_at<s.expires_at
    AND COALESCE(c.created_at,v.created_at,a.created_at)<=?
    AND (SELECT count(*) FROM visual_session_events WHERE session_id=l.session_id AND kind GLOB 'session.native_*')
          =1+(v.seq IS NOT NULL)+(c.seq IS NOT NULL)
    AND ((l.state='admitted' AND l.verified_at IS NULL AND l.cleaned_at IS NULL AND v.seq IS NULL AND c.seq IS NULL)
      OR (l.state='verified' AND s.worker_id IS NULL AND s.worker_pid IS NULL
        AND typeof(l.verified_at)='integer' AND l.verified_at>=a.created_at
        AND typeof(v.seq)='integer' AND v.seq>a.seq AND v.detail_json='{}'
        AND typeof(v.created_at)='integer' AND v.created_at>=l.verified_at
        AND ((l.cleaned_at IS NULL AND c.seq IS NULL)
          OR (typeof(l.cleaned_at)='integer' AND l.cleaned_at>=v.created_at
            AND typeof(c.seq)='integer' AND c.seq>v.seq AND c.detail_json='{}'
            AND typeof(c.created_at)='integer' AND c.created_at>=l.cleaned_at))))`;
const PRIOR_NATIVE = `SELECT * FROM (${NATIVE_EVIDENCE}) n WHERE gateway_id<>? AND stage<>'completed'
  AND NOT EXISTS (SELECT 1 FROM visual_native_cleanup_holds h WHERE h.session_id=n.session_id)
  AND EXISTS (SELECT 1 FROM visual_storage_pins p WHERE p.session_id=n.session_id)`;

function nowIso(value: number | null): string | null {
  return value === null ? null : new Date(value).toISOString();
}

function parseArray<T extends string>(value: string, allowed: readonly T[]): T[] {
  try {
    const parsed = JSON.parse(value) as unknown;
    if (!Array.isArray(parsed) || parsed.some(item => typeof item !== "string" || !allowed.includes(item as T))) {
      throw new Error("invalid");
    }
    return [...new Set(parsed as T[])];
  } catch {
    throw new ToolError("Visual session capability state is invalid", "visual_session_corrupt");
  }
}

function parseTarget(value: string): VisualTarget {
  try {
    const parsed = JSON.parse(value) as VisualTarget;
    if (!parsed || (parsed.kind !== "browser" && parsed.kind !== "desktop")) throw new Error("invalid");
    if (parsed.url !== undefined && (typeof parsed.url !== "string" || parsed.url.length > 2048)) throw new Error("invalid");
    return parsed;
  } catch {
    throw new ToolError("Visual session target state is invalid", "visual_session_corrupt");
  }
}

function normalizeTarget(raw: VisualTarget): VisualTarget {
  if (!raw || (raw.kind !== "browser" && raw.kind !== "desktop")) throw new ToolError("Visual target must be browser or desktop", "invalid_arguments");
  if (raw.kind === "desktop" && raw.url !== undefined) throw new ToolError("Desktop sessions do not accept a URL", "invalid_arguments");
  if (raw.url !== undefined) {
    if (typeof raw.url !== "string" || raw.url.length === 0 || raw.url.length > 2048) throw new ToolError("Invalid visual target URL", "invalid_arguments");
    let url: URL;
    try { url = new URL(raw.url); } catch { throw new ToolError("Invalid visual target URL", "invalid_arguments"); }
    if (url.protocol !== "http:" && url.protocol !== "https:") throw new ToolError("Visual target URL must use http or https", "invalid_arguments");
    if (url.username || url.password) throw new ToolError("Visual target URL must not contain credentials", "invalid_arguments");
    return { kind: "browser", url: url.toString() };
  }
  return { kind: raw.kind };
}

function normalizeCapabilities(raw: string[] | undefined): VisualCapability[] {
  const values = raw ?? ["observe"];
  if (!values.length || values.length > VISUAL_CAPABILITIES.length) throw new ToolError("Invalid visual capability set", "invalid_arguments");
  if (!values.includes("observe")) throw new ToolError("Visual sessions must grant observe capability", "invalid_arguments");
  if (values.some(value => !VISUAL_CAPABILITIES.includes(value as VisualCapability))) {
    throw new ToolError("Unsupported visual capability", "invalid_arguments");
  }
  return [...new Set(values)] as VisualCapability[];
}

type ManagedLease={principal:Principal;nextBudget:number;nextRetry:number;task?:Promise<void>;budgetTask?:Promise<void>};
type HistoryViewer = Pick<ToolContext, "db" | "config" | "principal">;
type HistoryOpen = {
  view: WeakRef<VisualSessionView>;
  identity: Readonly<Pick<VisualSessionView, "id" | "generation" | "gateway_id" | "created_at" | "expires_at" | "status">>;
  sub: string; tokenId: string; scopes: string; expiresAt?: number; deadline: number;
};
type WatchdogOptions={auth:Pick<AuthService,"isPrincipalActive">;intervalMs?:number;budgetIntervalMs?:number;maxSessions?:number};
export class VisualSessionManager {
  private readonly temp: VisualTempStore;
  private readonly bindings:Map<string,WorkerBinding>;
  private readonly nativeStarts:Map<string,VisualWorkerSupervisor>;
  private readonly cleanupTasks:Map<string,Promise<boolean>>;
  readonly hostId: string;
  private readonly watchdog?:WatchdogOptions;
  private readonly leases=new Map<string,ManagedLease>();
  // Only openImpl can associate a result with the original in-process lease.
  // No field on the serializable view is an authority or a lookup handle.
  readonly #historyOpens = new WeakMap<ManagedLease, HistoryOpen>();
  private readonly reservations=new Set<string>();
  private readonly operations=new Set<Promise<unknown>>();
  private shutdownTask:Promise<void>|null=null;
  private watchdogTimer:ReturnType<typeof setInterval>|null=null;
  private watchdogClosing=false;
  private recoveryTask:Promise<void>;
  private nextRecovery=Infinity;
  private recoveryDelay=1000;

  constructor(
    private readonly db: Database,
    private readonly config: BridgeConfig,
    options: { hostId?: string; tempStore?: VisualTempStore; watchdog?:WatchdogOptions } = {},
  ) {
    this.hostId = options.hostId ?? HOST_ID;
    this.watchdog=options.watchdog;
    if(this.watchdog&&[this.watchdog.intervalMs??250,this.watchdog.budgetIntervalMs??2000,this.watchdog.maxSessions??8].some(n=>!Number.isSafeInteger(n)||n<1))
      throw new ToolError("Invalid watchdog limits","invalid_arguments");
    this.temp = options.tempStore ?? new VisualTempStore(config.dataDir);
    let bindings=bindingsByDb.get(db);
    if(!bindings){bindings=new Map();bindingsByDb.set(db,bindings);}
    this.bindings=bindings;
    let starts=nativeStartsByDb.get(db);
    if(!starts){starts=new Map();nativeStartsByDb.set(db,starts);}
    this.nativeStarts=starts;
    let cleanup=cleanupByDb.get(db);
    if(!cleanup){cleanup=new Map();cleanupByDb.set(db,cleanup);}
    this.cleanupTasks=cleanup;
    // Best-effort crash recovery for owned temporary directories. Active rows are
    // excluded by session id, and only manifest-owned directories older than the
    // stale threshold are removed.
    this.recoveryTask=this.recoverPriorLaunches(true);
    if(this.watchdog){
      this.watchdogTimer=setInterval(()=>this.watchdogTick(),this.watchdog.intervalMs??250);
      this.watchdogTimer.unref?.();
    }
  }

  private track<T>(fn:()=>Promise<T>):Promise<T>{
    if(this.watchdogClosing)return Promise.reject(new ToolError("Visual session capacity exhausted: gateway shutting down","worker_busy"));
    const p=fn();
    if(this.watchdog){
      this.operations.add(p);
      void p.then(()=>this.operations.delete(p),()=>this.operations.delete(p));
    }
    return p;
  }

  // Quarantined native launch intents consume capacity across restarts. This is
  // a conservative retained-session count, not a hard filesystem byte quota.
  private occupiedSlots():number{
    const unresolved=this.db.query(`SELECT session_id FROM visual_native_launches
      UNION SELECT session_id FROM visual_session_events WHERE kind GLOB 'session.native_*'
      UNION SELECT session_id FROM visual_storage_pins WHERE profile IS NOT NULL
      EXCEPT SELECT session_id FROM (${NATIVE_EVIDENCE}) WHERE stage='completed'
        AND (gateway_id<>? OR status<>'open' OR expires_at<=?)
      UNION SELECT session_id FROM visual_native_cleanup_holds`).all(Date.now(),this.hostId,Date.now()) as {session_id:string}[];
    return new Set([...this.reservations,...this.leases.keys(),...unresolved.map(r=>r.session_id)]).size;
  }

  private async active(principal:Principal):Promise<boolean>{
    if(!this.watchdog)return true;
    try{
      return !!principal.tokenId&&await this.watchdog.auth.isPrincipalActive(principal,"bridge.read")
        &&await this.watchdog.auth.isPrincipalActive(principal,"bridge.write");
    }catch{return false;}
  }

  private sameLease(row:VisualSessionRow,ctx:ToolContext):void{
    if(!this.watchdog)return;
    const lease=this.leases.get(row.id);
    if(this.watchdogClosing||!lease||lease.principal.tokenId!==ctx.principal.tokenId||lease.principal.kind!==ctx.principal.kind)
      throw new ToolError("Visual session authorization lease unavailable or changed","forbidden");
  }

  private async checkLease(row:VisualSessionRow,ctx:ToolContext):Promise<void>{
    if(!this.watchdog)return;
    this.sameLease(row,ctx);
    const lease=this.leases.get(row.id)!;
    if(!await this.active(lease.principal)){
      const current=this.row(row.id);
      if(this.effectiveStatus(current)==="open")this.markStatus(current,"revoked","visual authorization expired or revoked");
      await this.cleanupSession(current);
      throw new ToolError("Visual authorization expired or revoked","forbidden");
    }
    this.sameLease(this.row(row.id),ctx);
  }

  private watchdogTick():void{
    if(this.watchdogClosing)return;
    if(performance.now()>=this.nextRecovery)this.recoveryTask=this.recoverPriorLaunches();
    for(const [id,lease] of this.leases){
      if(lease.task||Date.now()<lease.nextRetry)continue;
      const task=this.checkManagedSession(id,lease).catch(()=>{lease.nextRetry=Date.now()+5000;});
      lease.task=task;
      void task.finally(()=>{if(lease.task===task)lease.task=undefined;});
    }
  }

  private async checkManagedSession(id:string,lease:ManagedLease):Promise<void>{
    let row=this.row(id);
    let status=this.effectiveStatus(row);
    if(status==="open"&&!await this.active(lease.principal)){
      row=this.row(id);
      if(this.effectiveStatus(row)==="open")this.markStatus(row,"revoked","visual authorization expired or revoked");
    }
    row=this.row(id);status=this.effectiveStatus(row);
    if(status!=="open"){
      if(row.status==="open")this.markStatus(row,status);
      if(await this.cleanupSession(row))this.leases.delete(id);
      else lease.nextRetry=Date.now()+5000;
      return;
    }
    if(!lease.budgetTask&&Date.now()>=lease.nextBudget&&this.liveBinding(row)&&this.nativeLaunch(id)&&parseTarget(row.target_json).kind==="browser"){
      lease.nextBudget=Date.now()+(this.watchdog?.budgetIntervalMs??2000);
      const task=this.enforceBrowserBudget(row).catch(()=>{});
      lease.budgetTask=task;
      void task.finally(()=>{if(lease.budgetTask===task)lease.budgetTask=undefined;});
    }
  }

  /** Close admission, stop the timer and drain owned cleanup before DB shutdown. */
  shutdownWatchdog():Promise<void>{
    if(this.shutdownTask)return this.shutdownTask;
    this.watchdogClosing=true;
    this.shutdownTask=this.drainWatchdog();
    return this.shutdownTask;
  }

  private async drainWatchdog():Promise<void>{
    if(this.watchdogTimer)clearInterval(this.watchdogTimer);
    this.watchdogTimer=null;
    // Snapshot outstanding checks before cleanup removes their leases.
    const checks=[...this.leases.values()].flatMap(l=>[l.task,l.budgetTask]);
    const rows=[...this.leases.keys()].map(id=>this.row(id));
    for(const row of rows)if(this.effectiveStatus(row)==="open")this.markStatus(row,"closed","gateway shutdown");
    // Start stopping workers immediately, not after their requests complete.
    await Promise.allSettled([...checks,...this.operations,...rows.map(row=>this.cleanupSession(row))]);
    await Promise.all([...this.leases.keys()].map(id=>this.cleanupSession(this.row(id))));
    await this.recoveryTask;
  }

  private requireOwner(ctx: ToolContext): void {
    if (ctx.config.accessProfile !== "owner") throw new ToolError("Visual sessions are owner-only", "forbidden");
  }

  private event(sessionId: string, kind: string, detail: Record<string, unknown> = {}): void {
    const seq = (this.db.query("SELECT COALESCE(MAX(seq),0)+1 AS seq FROM visual_session_events WHERE session_id=?").get(sessionId) as { seq: number }).seq;
    this.db.run(
      "INSERT INTO visual_session_events (session_id,seq,kind,detail_json,created_at) VALUES (?,?,?,?,?)",
      [sessionId, seq, kind, JSON.stringify(detail).slice(0, 4096), Date.now()],
    );
  }

  private row(id: string): VisualSessionRow {
    if (!SESSION_ID.test(id)) throw new ToolError("Invalid visual session id", "invalid_arguments");
    const row = this.db.query("SELECT * FROM visual_sessions WHERE id=?").get(id) as VisualSessionRow | null;
    if (!row) throw new ToolError("Visual session not found", "unknown_visual_session");
    return row;
  }

  private effectiveStatus(row: VisualSessionRow): VisualSessionStatus {
    if (row.revoked_at) return "revoked";
    if (row.closed_at) return "closed";
    if (row.gateway_id !== this.hostId) return "stale";
    if (row.expires_at <= Date.now()) return "expired";
    if(row.status==="open"&&(row.worker_id!==null||row.worker_pid!==null)&&!this.liveBinding(row))return "stale";
    return row.status;
  }

  private liveBinding(row:VisualSessionRow):WorkerBinding|undefined {
    const binding=this.bindings.get(row.id);
    if(!binding||binding.hostId!==this.hostId||row.gateway_id!==binding.hostId||
       row.worker_id!==binding.identity.worker_id||row.worker_pid!==binding.identity.pid)return undefined;
    const current=binding.worker.identity;
    return binding.worker.status==="ready"&&current.worker_id===binding.identity.worker_id&&
      current.pid===binding.identity.pid&&current.generation===binding.identity.generation?binding:undefined;
  }

  private nativeLaunch(id:string):NativeLaunch|null{
    return this.db.query("SELECT * FROM visual_native_launches WHERE session_id=?").get(id) as NativeLaunch|null;
  }

  private held(id:string):boolean{
    return !!this.db.query("SELECT 1 FROM visual_native_cleanup_holds WHERE session_id=?").get(id);
  }
  private nativeHistory(id:string):boolean{
    return this.held(id)||!!this.db.query("SELECT 1 FROM visual_storage_pins WHERE session_id=? AND profile IS NOT NULL").get(id)||
      !!this.db.query("SELECT 1 FROM visual_session_events WHERE session_id=? AND kind GLOB 'session.native_*' LIMIT 1").get(id);
  }

  private nativeStage(id:string):EvidenceStage|null{
    return this.db.query<{stage:EvidenceStage},[number,string]>(
      `SELECT stage FROM (${NATIVE_EVIDENCE}) WHERE session_id=?`).get(Date.now(),id)?.stage??null;
  }

  private admitNative(row:VisualSessionRow,token:string):void{
    const {id,generation,owner_sub,created_at,expires_at}=row;
    const admitted=Date.now();
    const deny=():never=>{throw new ToolError("Native launch admission not committed","worker_busy");};
    // Do not count a savepoint or a trigger's substitute insert as our own.
    const direct=()=>{if(!this.db.query("SELECT 1 WHERE changes()=1").get())deny();};
    const exact=()=>this.nativeStage(id)==="admitted"&&this.db.query(`SELECT 1 FROM visual_native_launches l JOIN visual_sessions s ON s.id=l.session_id
      WHERE l.session_id=? AND l.session_generation=? AND l.gateway_id=? AND l.token=? AND l.admitted_at=?
        AND l.state='admitted' AND l.verified_at IS NULL AND l.cleaned_at IS NULL AND l.checked_at IS NULL
        AND s.generation=l.session_generation AND s.gateway_id=l.gateway_id AND s.owner_sub=? AND s.access_profile='owner'
        AND s.created_at=? AND s.expires_at=? AND s.expires_at>? AND s.status='open'
        AND s.capabilities_json=? AND s.target_json=? AND s.closed_at IS NULL AND s.revoked_at IS NULL
        AND s.worker_id IS NULL AND s.worker_pid IS NULL`)
      .get(id,generation,this.hostId,token,admitted,owner_sub,created_at,expires_at,Date.now(),row.capabilities_json,row.target_json);
    if(this.db.inTransaction||admitted<created_at||admitted>=expires_at)deny();
    this.db.transaction(()=>{
      if(this.nativeHistory(id))deny();
      this.db.run("INSERT INTO visual_native_launches(session_id,session_generation,gateway_id,token,state,admitted_at) VALUES(?,?,?,?,?,?)",
        [id,generation,this.hostId,token,"admitted",admitted]);
      direct();
      this.event(id,"session.native_launch_admitted",{});
      direct();
      if(!exact())deny();
    }).immediate();
    if(this.db.inTransaction||!exact())deny();
  }

  /** Trusted internal launch path. The intent is committed before any spawn. */
  startNativeWorker(ctx:ToolContext,id:string,generation:number,worker:VisualWorkerSupervisor):Promise<VisualSessionView>{
    return this.track(()=>this.startNativeWorkerImpl(ctx,id,generation,worker));
  }
  private async startNativeWorkerImpl(ctx:ToolContext,id:string,generation:number,worker:VisualWorkerSupervisor):Promise<VisualSessionView>{
    this.requireOpen(this.row(id),ctx,generation);
    if(this.db.inTransaction)throw new ToolError("Native launch requires an independent transaction","worker_busy");
    await this.checkLease(this.row(id),ctx);
    if(!ctx.principal.scopes.includes("bridge.write"))throw new ToolError("Native launch requires bridge.write","forbidden");
    const path=await this.temp.filePath(id,generation,"native-stop.json");
    const exists=await lstat(path).then(()=>true,e=>{if((e as NodeJS.ErrnoException).code==="ENOENT")return false;throw e;});
    if(exists)throw new ToolError("Native receipt already exists","worker_busy");
    const row=this.row(id);
    this.requireOpen(row,ctx,generation);
    const dynamicTarget=dynamicBrowserWorkerTarget(worker);
    if(dynamicTarget && row.target_json!==JSON.stringify({kind:"browser",url:dynamicTarget}))
      throw new ToolError("Dynamic browser launch target mismatch","forbidden");
    if(row.worker_id!==null||row.worker_pid!==null||this.nativeLaunch(id)||this.nativeHistory(id)||this.bindings.has(id)||
       [...this.nativeStarts.values()].includes(worker)||[...this.bindings.values()].some(b=>b.worker===worker))
      throw new ToolError("Visual session or worker already admitted","worker_busy");
    const token=randomBytes(16).toString("hex");
    worker.configureDurableReceipt(token,path);
    const pin=storagePin(this.db,id);
    this.admitNative(row,token);
    this.nativeStarts.set(id,worker);
    try{
      // Admission is durable before creation. Keep the create handle through
      // independent profile-pin commit; the worker never adopts an old profile.
      this.temp.prepareProfile(id,generation,pin.identity,profile=>{
        if(this.db.inTransaction||this.held(id)||!samePin(this.db,id,pin))throw new Error("Native storage reservation changed");
        this.db.run("UPDATE visual_storage_pins SET profile=? WHERE session_id=? AND identity=? AND profile IS NULL",
          [profile,id,pin.identity]);
        if(!this.db.query("SELECT 1 WHERE changes()=1").get()||this.db.inTransaction||this.held(id)||
           !samePin(this.db,id,{...pin,profile})||this.nativeStage(id)!=="admitted"||this.nativeLaunch(id)?.token!==token)
          throw new Error("Native profile admission not committed");
        this.requireOpen(this.row(id),ctx,generation);
      });
      await worker.start();
      await this.checkLease(this.row(id),ctx);
      this.requireOpen(this.row(id),ctx,generation);
      return this.bindWorker(ctx,id,generation,worker,async identity=>worker.verifiedNativeTreeStopped(identity.generation));
    }catch(error){
      await worker.stop("native launch failed").catch(()=>{});
      const current=this.row(id);
      if(this.effectiveStatus(current)==="open")this.markStatus(current,"failed","native launch failed");
      await this.cleanupSession(current);
      throw error;
    }
  }

  private acceptNativeReceipt(row:VisualSessionRow,launch:NativeLaunch):void{
    const {id,generation,gateway_id:gateway}=row;
    const refuse=():never=>{throw new ToolError("Native launch state identity mismatch","worker_termination_unknown");};
    if(this.db.inTransaction||launch.session_id!==id||launch.session_generation!==generation||
       launch.gateway_id!==gateway||launch.state!=="admitted")refuse();
    const pin=storagePin(this.db,id);
    const direct=()=>{if(!this.db.query("SELECT 1 WHERE changes()=1").get())refuse();};
    const check=(verified:number|null)=>{
      const session=this.row(id),current=this.nativeLaunch(id);
      if(this.held(id)||!samePin(this.db,id,pin)||this.nativeStage(id)!==(verified===null?"admitted":"verified")||
         !current||current.token!==launch.token||current.admitted_at!==launch.admitted_at||current.verified_at!==verified||
         session.generation!==generation||session.gateway_id!==gateway||session.owner_sub!==row.owner_sub||
         session.created_at!==row.created_at||session.expires_at!==row.expires_at||this.effectiveStatus(session)==="open"||
         (verified===null&&(session.worker_id!==row.worker_id||session.worker_pid!==row.worker_pid)))refuse();
    };
    this.temp.acceptReceipt(id,generation,row.owner_sub,pin,launch.token,()=>{
      // No asynchronous gap between verifying the retained handles and
      // committing the matching receipt, binding removal and evidence event.
      this.db.transaction(()=>{
        check(null);
        const now=Date.now();
        this.db.run("UPDATE visual_native_launches SET state='verified',verified_at=? WHERE session_id=? AND token=? AND state='admitted'",
          [now,id,launch.token]);
        direct();
        this.db.run("UPDATE visual_sessions SET worker_id=NULL,worker_pid=NULL WHERE id=? AND generation=? AND gateway_id=? AND worker_id IS ? AND worker_pid IS ?",
          [id,generation,gateway,row.worker_id,row.worker_pid]);
        direct();
        this.event(id,"session.native_tree_verified",{});
        direct();
        check(now);
      }).immediate();
    });
  }

  // Only trusted in-process backend code can call this. Never expose a tool
  // accepting a worker command, PID, or a caller-supplied termination claim.
  bindWorker(ctx:ToolContext,id:string,generation:number,worker:VisualWorkerSupervisor,
      verifyTreeStopped:(identity:BoundIdentity)=>Promise<boolean>):VisualSessionView {
    const row=this.row(id);
    this.requireOpen(row,ctx,generation);
    if(!ctx.principal.scopes.includes("bridge.write"))throw new ToolError("Binding a visual worker requires bridge.write","forbidden");
    if(row.worker_id!==null||row.worker_pid!==null||this.bindings.has(id))throw new ToolError("Visual session already has a worker binding","worker_busy");
    const launch=this.nativeLaunch(id);
    if((!launch&&this.nativeHistory(id))||(launch&&(launch.state!=="admitted"||this.nativeStarts.get(id)!==worker)))throw new ToolError("Native launch belongs to another worker","worker_busy");
    if([...this.bindings.values()].some(b=>b.worker===worker))throw new ToolError("Visual worker already belongs to a session","worker_busy");
    const current=worker.identity;
    if(worker.status!=="ready"||!current.worker_id||!current.pid||!Number.isSafeInteger(current.generation)||current.generation<1)
      throw new ToolError("Visual worker is not ready","worker_unavailable");
    const identity=Object.freeze({worker_id:current.worker_id,generation:current.generation,pid:current.pid});
    const binding:WorkerBinding={hostId:this.hostId,worker,identity,verifyTreeStopped};
    this.db.transaction(()=>{
      this.db.run("UPDATE visual_sessions SET worker_id=?,worker_pid=? WHERE id=? AND generation=? AND gateway_id=? AND status='open'",
        [identity.worker_id,identity.pid,id,generation,this.hostId]);
      this.event(id,"session.worker_bound",{worker_generation:identity.generation});
    })();
    this.bindings.set(id,binding);
    return this.view(this.row(id),false);
  }

  // Only the explicitly launched synthetic worker accepts actions. Bind
  // reads and writes to the same in-process generation and serialize them:
  // each observed revision authorizes at most one irreversible dispatch.
  private readonly actionState = new WeakMap<WorkerBinding, { busy:boolean; revision?:number; refs?:readonly BrowserReference[]; blocked:boolean }>();

  requestBrowserAction(ctx:ToolContext,id:string,generation:number,input:BrowserAction,
      signal?:AbortSignal):Promise<BrowserActionReceipt> {
    return this.track(async()=>{
      const action=checkedBrowserAction(input);
      const capability=action.op==="navigate" ? "navigate" : "semantic_interact";
      return this.dispatchVisual(ctx,id,generation,capability,ACTION_METHOD,action,{timeoutMs:10000,signal},action) as Promise<BrowserActionReceipt>;
    });
  }

  // Observation-only dispatch stays separate, including for internal callers.
  requestObservation(ctx:ToolContext,id:string,generation:number,capability:"observe"|"screenshot",
      method:string,params:Record<string,unknown>={},opts:{timeoutMs?:number;signal?:AbortSignal}={}):Promise<unknown>{
    return this.track(async()=>{
      if((capability!=="observe"&&capability!=="screenshot")||typeof method!=="string"||method===ACTION_METHOD||method==="owned_button_invoke")
        throw new ToolError("Only observation dispatch is qualified","forbidden");
      return this.dispatchVisual(ctx,id,generation,capability,method,params,opts);
    });
  }

  private async dispatchVisual(ctx:ToolContext,id:string,generation:number,capability:VisualCapability,
      method:string,params:Record<string,unknown>,opts:{timeoutMs?:number;signal?:AbortSignal},action?:BrowserAction):Promise<unknown>{
    const row=this.row(id);
    this.requireOpen(row,ctx,generation,capability);
    const binding=this.liveBinding(row);
    if(!binding)throw new ToolError("No live worker bound to this visual session","worker_unavailable");
    const budgeted=this.nativeLaunch(id)!==null&&parseTarget(row.target_json).kind==="browser";
    const {worker_id,pid}=binding.identity;
    const interactive=worker_id==="managed-actions:"+pid;
    const managed=interactive||worker_id==="managed-observe:"+pid;
    const dynamicTarget=dynamicBrowserWorkerTarget(binding.worker);
    const approved=browserFixturePages(dynamicTarget??ACTION_START);
    // A malformed reserved identity must not fall through to generic worker methods.
    if(!managed&&(worker_id.startsWith("managed-observe:")||worker_id.startsWith("managed-actions:")))
      throw new ToolError("Managed browser worker identity mismatch","forbidden");
    const check=(current:VisualSessionRow)=>{
      this.requireOpen(current,ctx,generation,capability);
      if(this.liveBinding(current)!==binding)throw new ToolError("Visual worker changed","visual_session_stale");
      if(managed&&!action && !(capability==="observe" && (method==="observe"||method==="initialize")) &&
          !(capability==="screenshot" && method==="screenshot"))
        throw new ToolError("Wrong method for browser capability","forbidden");
      if(dynamicTarget && !interactive)throw new ToolError("Dynamic browser worker identity mismatch","forbidden");
      if(!interactive&&!action)return;
      if(!interactive||!budgeted||!this.watchdog||ctx.db!==this.db||ctx.config!==this.config||this.config.lab!==false||
          !ctx.principal.tokenId||current.target_json!==JSON.stringify({kind:"browser",url:approved.overview})||
          this.nativeStage(id)!=="admitted"||this.db.inTransaction)
        throw new ToolError("Expected the owned interactive browser fixture","forbidden");
      this.requireOpen(current,ctx,generation,"observe");
    };
    check(row);
    const state=interactive ? this.actionState.get(binding) ?? {busy:false,blocked:false,revision:undefined} : undefined;
    let observed:BrowserReference|undefined;
    if(state){
      if(state.blocked)throw new ToolError("Browser action requires reconciliation","input_outcome_unknown");
      if(state.busy)throw new ToolError("Browser operation already in progress","worker_busy");
      if(action){
        observed=state.refs?.find(r=>r.ref===action.ref && r.op===action.op);
        if(!observed || state.revision!==action.expected_revision)
          throw new ToolError("Observe again before issuing a browser action","version_mismatch");
      }
      state.busy=true;
      this.actionState.set(binding,state);
    }
    const detail=action ? {request_id:randomUUID(),op:action.op,expected_revision:action.expected_revision} : undefined;
    const record=(kind:string,data:Record<string,unknown>)=>{
      if(this.db.inTransaction)throw new ToolError("Independent browser receipt required","worker_busy");
      this.event(id,kind,data);
      const last=this.db.query("SELECT kind,detail_json FROM visual_session_events WHERE session_id=? ORDER BY seq DESC LIMIT 1")
        .get(id) as {kind:string;detail_json:string}|null;
      if(!last||last.kind!==kind||last.detail_json!==JSON.stringify(data))
        throw new ToolError("Browser action evidence was not recorded","worker_busy");
    };
    let sent=false;
    try{
      await this.checkLease(row,ctx);
      if(budgeted)await this.enforceBrowserBudget(row);
      await this.checkLease(this.row(id),ctx);
      const now=this.row(id);
      check(now);
      if(now.expires_at-Date.now()<100)throw new ToolError("Visual session deadline is too close","visual_session_closed");
      opts.signal?.throwIfAborted();
      if(detail){
        // Autocommit before IPC. No input text or arbitrary page data in events.
        record("session.browser_action_admitted",detail);
        check(this.row(id));
      }
      const remaining=now.expires_at-Date.now();
      if(remaining<100)throw new ToolError("Visual session deadline is too close","visual_session_closed");
      if(state){state.revision=undefined;state.refs=undefined;}
      sent=true;
      const result=await binding.worker.request(method,params,{...opts,timeoutMs:Math.min(opts.timeoutMs??binding.worker.defaultRequestTimeoutMs,remaining)});
      const after=this.row(id);
      check(after);
      if(budgeted)await this.enforceBrowserBudget(after);
      await this.checkLease(this.row(id),ctx);
      check(this.row(id));
      if(action&&detail){
        const receipt=checkedActionReceipt(action,result,observed!);
        record("session.browser_action_verified",{...detail,revision:receipt.revision});
        return receipt;
      }
      if(state&&method==="observe"){
        const v=result as {revision?:number;url?:string;references?:unknown;truncated?:boolean};
        if(!v||typeof v.truncated!=="boolean"||!Number.isSafeInteger(v.revision)||(v.revision??0)<1||(v.url!==approved.overview&&v.url!==approved.review))
          throw new ToolError("Invalid browser revision","worker_protocol_error");
        state.refs=checkedBrowserReferences(v.references,v.url,v.truncated,approved.overview);
        state.revision=v.revision;
      }
      return result;
    }catch(error){
      if(!sent||!detail||!state)throw error;
      state.blocked=true;
      // An orphaned admission is itself unresolved if the event sink failed.
      try{record("session.browser_action_unknown",detail);}catch{}
      throw new ToolError("Browser action outcome is unknown; do not replay","input_outcome_unknown");
    }finally{if(state)state.busy=false;}
  }

  /** Sampled admission/return budget, not an OS filesystem quota. */
  private async enforceBrowserBudget(row:VisualSessionRow):Promise<void>{
    const started=Date.now();
    let usage:VisualTempUsage|null=null;
    try{usage=await this.temp.browserUsage(row.id,row.generation);}catch{/* Fail closed on incomplete accounting. */}
    if(usage&&!usage.truncated&&usage.bytes<=usage.limit_bytes&&usage.files<=usage.limit_files){
      // Successful boundary scans also satisfy periodic storage sampling.
      // Use the start time, not completion, so slow scans cannot extend the interval.
      const lease=this.leases.get(row.id);
      if(lease)lease.nextBudget=Math.max(lease.nextBudget,started+(this.watchdog?.budgetIntervalMs??2000));
      return;
    }
    const current=this.row(row.id);
    if(this.effectiveStatus(current)==="open"){
      this.markStatus(current,"failed","browser storage budget exceeded or unavailable");
      await this.cleanupSession(current);
    }
    throw new ToolError("Browser storage budget exceeded or unavailable","visual_quota_exceeded");
  }

  private async releaseWorker(row:VisualSessionRow):Promise<void>{
    const current=this.row(row.id);
    const launch=this.nativeLaunch(row.id);
    if(launch){
      if(launch.session_generation!==current.generation||launch.gateway_id!==current.gateway_id||
         !/^[a-f0-9]{32}$/.test(launch.token))
        throw new ToolError("Native launch state identity mismatch","worker_termination_unknown");
      if(launch.state==="verified"){
        if(!Number.isSafeInteger(launch.verified_at)||launch.verified_at!<launch.admitted_at||
           current.worker_id!==null||current.worker_pid!==null)
          throw new ToolError("Invalid durable termination state","worker_termination_unknown");
        this.nativeStarts.delete(row.id);this.bindings.delete(row.id);return;
      }
      const worker=this.nativeStarts.get(row.id);
      if(worker&&launch.gateway_id===this.hostId)await worker.stop("session closed");
      try{this.acceptNativeReceipt(current,launch);}
      catch{throw new ToolError("Durable native termination receipt unavailable or invalid; retaining temporary storage","worker_termination_unknown");}
      this.nativeStarts.delete(row.id);this.bindings.delete(row.id);return;
    }
    if(current.worker_id===null&&current.worker_pid===null)return;
    const binding=this.bindings.get(row.id);
    if(!binding||current.gateway_id!==this.hostId||binding.hostId!==this.hostId||
       current.worker_id!==binding.identity.worker_id||current.worker_pid!==binding.identity.pid)
      throw new ToolError("Worker termination evidence unavailable; retaining temporary storage","worker_termination_unknown");
    if(binding.release)return binding.release;
    const task=(async()=>{
      if(binding.worker.identity.generation!==binding.identity.generation)
        throw new ToolError("Worker generation changed; retaining temporary storage","worker_termination_unknown");
      await binding.worker.stop("session closed");
      const verified=await binding.verifyTreeStopped(binding.identity);
      if(!verified||binding.worker.identity.generation!==binding.identity.generation||binding.worker.identity.pid!==null||
          !["stopped","failed"].includes(binding.worker.status))
        throw new ToolError("Owned worker tree termination not verified; retaining temporary storage","worker_termination_unknown");
      this.db.transaction(()=>{
        this.db.run("UPDATE visual_sessions SET worker_id=NULL,worker_pid=NULL WHERE id=? AND generation=? AND gateway_id=? AND worker_id=? AND worker_pid=?",
          [row.id,row.generation,this.hostId,binding.identity.worker_id,binding.identity.pid]);
        this.event(row.id,"session.worker_released",{worker_generation:binding.identity.generation});
      })();
      if(this.bindings.get(row.id)===binding)this.bindings.delete(row.id);
    })();
    binding.release=task;
    try{await task;}finally{if(binding.release===task)binding.release=undefined;}
  }

  // A read that notices a stale gateway, or a repeated close, must not
  // normalize invalid native evidence into an apparently completed session.
  private invalidNativeStatus(row:VisualSessionRow):boolean{
    if(!["open","closed","revoked","expired","stale","failed"].includes(row.status))
      return !!this.nativeLaunch(row.id)||this.nativeHistory(row.id);
    return row.status==="open"&&row.gateway_id===this.hostId&&row.expires_at>Date.now()&&
      this.nativeLaunch(row.id)?.cleaned_at!=null;
  }

  private markStatus(row: VisualSessionRow, status: VisualSessionStatus, error: string | null = null): void {
    if (this.invalidNativeStatus(row)||(row.status === status && row.last_error === error)) return;
    this.db.transaction(()=>{
      const now=Date.now();
      this.db.run("UPDATE visual_sessions SET status=?,last_error=?,closed_at=CASE WHEN ? IN ('closed','revoked') THEN COALESCE(closed_at,?) ELSE closed_at END,revoked_at=CASE WHEN ?='revoked' THEN COALESCE(revoked_at,?) ELSE revoked_at END WHERE id=?", [status,error,status,now,status,now,row.id]);
      this.event(row.id, `session.${status}`, error ? { error } : {});
    })();
  }

  private authorizeBase(row: VisualSessionRow, ctx: ToolContext, generation: number): void {
    this.requireOwner(ctx);
    if (row.owner_sub !== ctx.principal.sub || row.access_profile !== ctx.config.accessProfile) {
      throw new ToolError("Visual session is not owned by this principal", "forbidden");
    }
    if (!Number.isSafeInteger(generation) || generation !== row.generation) {
      throw new ToolError("Visual session generation is stale", "visual_session_generation_mismatch");
    }
  }

  private requireOpen(row: VisualSessionRow, ctx: ToolContext, generation: number, required: VisualCapability = "observe"): void {
    this.authorizeBase(row, ctx, generation);
    const status = this.effectiveStatus(row);
    if (status !== "open") {
      if ((status === "stale" || status === "expired") && row.status === "open") this.markStatus(row, status);
      throw new ToolError(`Visual session is ${status}`, status === "stale" ? "visual_session_stale" : "visual_session_closed");
    }
    this.sameLease(row,ctx);
    if (!ctx.principal.scopes.includes("bridge.read")) throw new ToolError("Visual observation requires bridge.read", "forbidden");
    const capabilities = parseArray(row.capabilities_json, VISUAL_CAPABILITIES);
    if (!capabilities.includes(required)) throw new ToolError(`Visual session lacks ${required} capability`, "forbidden");
    if ((required === "semantic_interact" || required === "navigate") && !ctx.principal.scopes.includes("bridge.write")) {
      throw new ToolError("Visual interaction requires bridge.write", "forbidden");
    }
  }

  private view(row: VisualSessionRow, includeTemp: boolean): VisualSessionView {
    const status = this.effectiveStatus(row);
    if (status !== row.status && (status === "expired" || status === "stale")) this.markStatus(row, status);
    return {
      id: row.id,
      generation: row.generation,
      status,
      label: row.label,
      target: status === "open" ? parseTarget(row.target_json) : null,
      capabilities: status === "open" ? parseArray(row.capabilities_json, VISUAL_CAPABILITIES) : [],
      gateway_id: status === "open" ? row.gateway_id : null,
      worker_id: status === "open" ? row.worker_id : null,
      worker_pid: status === "open" ? row.worker_pid : null,
      created_at: nowIso(row.created_at)!,
      expires_at: nowIso(row.expires_at)!,
      closed_at: nowIso(row.closed_at),
      temp: null,
      last_error: row.last_error,
    };
  }

  open(ctx:ToolContext,input:{target:VisualTarget;capabilities?:string[];ttl_ms?:number;label?:string}):Promise<VisualSessionView>{
    return this.track(()=>this.openImpl(ctx,input));
  }
  private async openImpl(ctx: ToolContext, input: { target: VisualTarget; capabilities?: string[]; ttl_ms?: number; label?: string }): Promise<VisualSessionView> {
    this.requireOwner(ctx);
    if (!ctx.principal.scopes.includes("bridge.write")) throw new ToolError("Opening a visual session requires bridge.write", "forbidden");
    const target = normalizeTarget(input.target);
    const capabilities = normalizeCapabilities(input.capabilities);
    const ttl = Math.max(1000, Math.min(input.ttl_ms ?? DEFAULT_TTL_MS, MAX_TTL_MS));
    const id = `vs_${randomBytes(12).toString("hex")}`;
    const began = performance.now();
    let lease: ManagedLease | undefined;
    const generation = 1;
    const createdAt = Date.now();
    const expiresAt = createdAt + ttl;
    const label = input.label ? input.label.slice(0, 120) : null;
    if(this.watchdog){
      if(!await this.active(ctx.principal))throw new ToolError("Visual authorization inactive","forbidden");
      if(this.watchdogClosing||this.occupiedSlots()>=(this.watchdog.maxSessions??8))
        throw new ToolError("Visual session capacity exhausted","worker_busy");
      this.reservations.add(id);
    }
    let creation:ReturnType<typeof reserveNamespace>|undefined;
    try{
      if(process.platform==="win32"&&process.arch==="x64"){
        creation=reserveNamespace(this.db,id);
        await this.temp.createManaged(id,generation,ctx.principal.sub,creation.publish);
      }else await this.temp.create(id,generation,ctx.principal.sub);
    }
    catch(error){if(this.watchdog)this.reservations.delete(id);throw error;}
    try {
      if(this.watchdogClosing)throw new ToolError("Visual gateway shutting down","forbidden");
      if(this.watchdog&&!await this.active(ctx.principal))throw new ToolError("Visual authorization inactive","forbidden");
      if(this.watchdogClosing)throw new ToolError("Visual gateway shutting down","forbidden");
      this.db.transaction(() => {
        this.db.run(
          "INSERT INTO visual_sessions (id,owner_sub,access_profile,generation,gateway_id,worker_id,worker_pid,capabilities_json,target_json,label,status,created_at,expires_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
          [id, ctx.principal.sub, ctx.config.accessProfile, generation, this.hostId, null, null, JSON.stringify(capabilities), JSON.stringify(target), label, "open", createdAt, expiresAt],
        );
        this.event(id, "session.opened", { target_kind: target.kind, capabilities });
        creation?.release();
      })();
      if(this.watchdog){
        lease={principal:{...ctx.principal,scopes:[...ctx.principal.scopes]},nextBudget:0,nextRetry:0};
        this.leases.set(id,lease);
      }
    } catch (error) {
      if(creation){
        try{creation.abandon(pin=>this.temp.abandonManaged(id,generation,pin));}
        catch{/* Keep the original reservation if any effect is uncertain. */}
      }else await this.temp.cleanup(id, generation, ctx.principal.sub).catch(() => {});
      throw error;
    }finally{if(this.watchdog)this.reservations.delete(id);}
    if(this.watchdogClosing){await this.closeImpl(ctx,id,generation);throw new ToolError("Visual gateway shutting down","forbidden");}
    const view = await this.getImpl(ctx, id, generation);
    if (lease && this.leases.get(id) === lease && !this.watchdogClosing && !this.db.inTransaction &&
        ctx.db === this.db && ctx.config === this.config && this.config.lab === false && this.config.accessProfile === "owner" &&
        view.status === "open" && view.gateway_id === this.hostId && lease.principal.kind === "bypass") {
      const { sub, tokenId, scopes, expiresAt: tokenExpiry } = lease.principal;
      if (tokenId && /^[a-f0-9]{64}$/.test(tokenId) && scopes.every(scope => typeof scope === "string")) {
        const until = Math.min(expiresAt, tokenExpiry === undefined ? Infinity : tokenExpiry * 1000);
        const identity = Object.freeze({ id, generation, gateway_id: this.hostId, status: "open" as const,
          created_at: nowIso(createdAt)!, expires_at: nowIso(expiresAt)! });
        this.#historyOpens.set(lease, { view: new WeakRef(view), identity, sub, tokenId, scopes: JSON.stringify(scopes),
          expiresAt: tokenExpiry, deadline: began + (until - createdAt) });
      }
    }
    return view;
  }

  /** @internal Pure identity check only. The evidence SELECT must still authorize the credential. */
  static hasManagedOpen(manager: VisualSessionManager, opened: VisualSessionView,
    viewer: HistoryViewer, auth: WatchdogOptions["auth"]): boolean {
    const id = Object.getOwnPropertyDescriptor(opened, "id")?.value;
    const lease = typeof id === "string" && manager.leases.get(id);
    if (!lease || manager.watchdogClosing || manager.watchdog?.auth !== auth ||
        viewer.db !== manager.db || viewer.config !== manager.config || manager.db.inTransaction ||
        manager.config.accessProfile !== "owner" || manager.config.lab !== false) return false;
    const proof = manager.#historyOpens.get(lease);
    if (!proof || proof.view.deref() !== opened || !(performance.now() < proof.deadline)) return false;
    const matches = (p: Principal) => p.kind === "bypass" && p.sub === proof.sub &&
      p.tokenId === proof.tokenId && p.expiresAt === proof.expiresAt && Array.isArray(p.scopes) &&
      JSON.stringify(p.scopes) === proof.scopes && p.scopes.includes("bridge.read") && p.scopes.includes("bridge.write");
    return matches(lease.principal) && matches(viewer.principal) &&
      Object.entries(proof.identity).every(([k, v]) => Object.getOwnPropertyDescriptor(opened, k)?.value === v);
  }

  /** @internal Pure in-process check, not a status API or an authorization
   * decision. The reader must separately check the live credential, native
   * receipt and stored binding together. Unlike assertOpen, never writes. */
  static matchesBoundNative(manager: VisualSessionManager, opened: VisualSessionView,
    viewer: HistoryViewer, auth: WatchdogOptions["auth"], workerId: string, pid: number): boolean {
    if (!VisualSessionManager.hasManagedOpen(manager, opened, viewer, auth)) return false;
    const b = manager.bindings.get(opened.id);
    if (!b || b.hostId !== manager.hostId || b.release || manager.cleanupTasks.has(opened.id) ||
        manager.nativeStarts.get(opened.id) !== b.worker || manager.actionState.get(b)?.blocked ||
        b.identity.generation !== 1 || b.identity.worker_id !== workerId || b.identity.pid !== pid) return false;
    const current = b.worker.identity;
    return b.worker.status === "ready" && current.generation === b.identity.generation &&
      current.worker_id === workerId && current.pid === pid;
  }

  get(ctx:ToolContext,id:string,generation:number):Promise<VisualSessionView>{
    return this.track(()=>this.getImpl(ctx,id,generation));
  }
  private async getImpl(ctx: ToolContext, id: string, generation: number): Promise<VisualSessionView> {
    const row = this.row(id);
    this.authorizeBase(row, ctx, generation);
    const status=this.effectiveStatus(row);
    if (status==="expired" || status==="closed" || status==="revoked") await this.cleanupSession(row);
    if(status==="open")await this.checkLease(row,ctx);
    const usage=status==="open"?(this.nativeLaunch(id)&&parseTarget(row.target_json).kind==="browser"
      ?await this.temp.browserUsage(id,generation):await this.temp.usage(id,generation)):null;
    const current=this.row(id);
    this.authorizeBase(current,ctx,generation);
    if(this.effectiveStatus(current)==="open")await this.checkLease(current,ctx);
    const view=this.view(this.row(id),false);
    if(view.status==="open")view.temp=usage;
    return view;
  }

  list(ctx: ToolContext, options: { limit: number; offset: number; status?: VisualSessionStatus }): { items: VisualSessionView[]; total: number; next_offset: number | null } {
    this.requireOwner(ctx);
    const rows = this.db.query("SELECT * FROM visual_sessions WHERE owner_sub=? ORDER BY created_at DESC,id DESC").all(ctx.principal.sub) as VisualSessionRow[];
    const visible = rows.filter(row => !options.status || this.effectiveStatus(row) === options.status);
    const page = visible.slice(options.offset, options.offset + options.limit);
    return {
      items: page.map(row => this.viewForPrincipal(row,ctx)),
      total: visible.length,
      next_offset: options.offset + page.length < visible.length ? options.offset + page.length : null,
    };
  }

  private viewForPrincipal(row:VisualSessionRow,ctx:ToolContext):VisualSessionView{
    const view=this.view(row,false);
    if(view.status==="open"&&this.watchdog){
      try{this.sameLease(row,ctx);}catch{return {...view,target:null,capabilities:[],gateway_id:null,worker_id:null,worker_pid:null,temp:null,label:null};}
    }
    return view;
  }

  /** Used by operation admission; this is not a session-creation-time check. */
  assertOpen(ctx: ToolContext, id: string, generation: number, capability: VisualCapability = "observe"): VisualSessionView {
    const row = this.row(id);
    this.requireOpen(row, ctx, generation, capability);
    return this.view(row, false);
  }

  async assertAuthorizedOpen(ctx:ToolContext,id:string,generation:number,capability:VisualCapability="observe"):Promise<VisualSessionView>{
    this.requireOpen(this.row(id),ctx,generation,capability);
    await this.checkLease(this.row(id),ctx);
    return this.assertOpen(ctx,id,generation,capability);
  }

  close(ctx:ToolContext,id:string,generation:number,revoke=false):Promise<VisualSessionView>{
    return this.track(()=>this.closeImpl(ctx,id,generation,revoke));
  }
  private async closeImpl(ctx: ToolContext, id: string, generation: number, revoke = false): Promise<VisualSessionView> {
    const row = this.row(id);
    this.authorizeBase(row, ctx, generation);
    if (!ctx.principal.scopes.includes("bridge.write")) throw new ToolError("Closing a visual session requires bridge.write","forbidden");
    if (this.invalidNativeStatus(row)) throw new ToolError("Native session requires reconciliation","worker_termination_unknown");
    if (this.effectiveStatus(row) === "closed" || this.effectiveStatus(row) === "revoked") {
      await this.cleanupSession(row);
      return this.view(this.row(id),false);
    }
    const now = Date.now();
    const status: VisualSessionStatus = revoke ? "revoked" : "closed";
    this.db.transaction(() => {
      this.db.run(
        revoke
          ? "UPDATE visual_sessions SET status='revoked',revoked_at=?,closed_at=COALESCE(closed_at,?) WHERE id=?"
          : "UPDATE visual_sessions SET status='closed',closed_at=? WHERE id=?",
        revoke ? [now, now, id] : [now, id],
      );
      this.event(id, revoke ? "session.revoked" : "session.closed", {});
    })();
    await this.cleanupSession(row);
    return this.view(this.row(id), false);
  }

  private async cleanupSession(row:VisualSessionRow):Promise<boolean>{
    const existing=this.cleanupTasks.get(row.id);
    if(existing)return existing;
    const task=(async()=>{
      let existingHold=false;
      try{
        const sameSession=()=>{
          const current=this.row(row.id);
          return this.effectiveStatus(current)!=="open"&&current.owner_sub===row.owner_sub&&
            current.access_profile===row.access_profile&&current.generation===row.generation&&current.gateway_id===row.gateway_id&&
            current.created_at===row.created_at&&current.expires_at===row.expires_at;
        };
        if(!sameSession())throw new Error("cleanup refused for open or changed session");
        const before=this.nativeLaunch(row.id);
        const stage=before?this.nativeStage(row.id):null;
        existingHold=this.held(row.id);
        if(existingHold||(before?(!stage||this.config.accessProfile!=="owner"):this.nativeHistory(row.id)))
          throw new Error("native launch evidence inconsistent; reconciliation required");
        if(stage==="completed"){
          this.leases.delete(row.id);
          return true;
        }
        await this.releaseWorker(row);
        const after=this.nativeLaunch(row.id);
        if(!sameSession()||(before?(!after||after.token!==before.token||after.session_generation!==row.generation||
           after.gateway_id!==row.gateway_id||after.admitted_at!==before.admitted_at||after.state!=="verified"||
           after.cleaned_at!==null||this.nativeStage(row.id)!=="verified"):!!after||this.nativeHistory(row.id)))
          throw new Error("native launch changed; reconciliation required");
        if(after){
          const intent=nativeCleanupIntent(this.db,this.hostId,row,after,()=>this.nativeStage(row.id));
          const ready=await this.temp.scannerPreflight(row.id,row.generation,row.owner_sub);
          intent.claim();
          if(!ready)throw new Error("native storage unavailable; reconciliation required");
          if(!await this.temp.cleanup(row.id,row.generation,row.owner_sub,{
            ...intent.storage,token:after.token,scanner:ready.scanner,check:intent.check,mutate:intent.mutate,
          }))throw new Error("native cleanup incomplete; reconciliation required");
          intent.complete(()=>this.event(row.id,"session.native_cleanup_completed",{}));
        }else{
          if(!await this.temp.cleanup(row.id,row.generation,row.owner_sub))throw new Error("cleanup incomplete");
          this.db.run("UPDATE visual_sessions SET last_error=NULL WHERE id=? AND last_error LIKE 'temp cleanup:%'",[row.id]);
        }
        this.leases.delete(row.id);
        return true;
      }catch(error){
        // Once an earlier attempt left a durable hold, this retry is fenced
        // before storage access. Do not erase the reason from that first attempt.
        this.db.run("UPDATE visual_sessions SET last_error=? WHERE id=? AND (?=0 OR last_error IS NULL OR last_error NOT LIKE 'temp cleanup:%')",
          ["temp cleanup: "+(error instanceof Error?error.message.slice(0,240):"failed"),row.id,existingHold?1:0]);
        return false;
      }
    })();
    this.cleanupTasks.set(row.id,task);
    try{return await task;}finally{if(this.cleanupTasks.get(row.id)===task)this.cleanupTasks.delete(row.id);}
  }

  // A launcher may publish its receipt after the first restart sweep.
  // Revisit only prior-host intents, never the full temporary-file scan.
  // Keep at most one sweep in flight, then back off while evidence is absent.
  private async recoverPriorLaunches(startup=false):Promise<void>{
    this.nextRecovery=Infinity;
    try{
      if(startup)await this.cleanupAbandoned();
      else await this.reconcilePriorLaunches();
      if(!this.db.query(`${PRIOR_NATIVE} LIMIT 1`).get(Date.now(),this.hostId))return;
    }catch{/* Preserve unresolved intents and retry transient reconciliation failures. */}
    this.nextRecovery=performance.now()+this.recoveryDelay;
    this.recoveryDelay=Math.min(60000,this.recoveryDelay*2);
  }

  private async reconcilePriorLaunches():Promise<{removed:string[];skipped:number}>{
    // Only reconcile prior-host intents with exact native receipts. Never
    // replay startup or treat PID absence as proof. Bound work per sweep.
    const prior=this.db.query(`SELECT s.* FROM visual_sessions s JOIN (${PRIOR_NATIVE}) l ON l.session_id=s.id
      ORDER BY COALESCE(l.checked_at,0),l.admitted_at,l.session_id LIMIT 32`).all(Date.now(),this.hostId) as VisualSessionRow[];
    const removed:string[]=[];let skipped=0;
    for(const row of prior){
      this.db.run("UPDATE visual_native_launches SET checked_at=? WHERE session_id=?",[Date.now(),row.id]);
      if(await this.cleanupSession(row))removed.push(row.id+"/g"+row.generation);else skipped++;
    }
    return {removed,skipped};
  }

  async cleanupAbandoned(): Promise<{ removed: string[]; skipped: number }> {
    const {removed,skipped}=await this.reconcilePriorLaunches();
    // Never let a missing launch or an already completed namespace fall back to age-based cleanup.
    const activeRows = this.db.query(`SELECT id FROM visual_sessions WHERE (status='open' AND gateway_id=? AND expires_at>?)
      OR worker_id IS NOT NULL OR worker_pid IS NOT NULL
      UNION SELECT session_id FROM visual_native_launches
      UNION SELECT session_id FROM visual_native_cleanup_holds
      UNION SELECT session_id FROM visual_storage_pins WHERE profile IS NOT NULL
      UNION SELECT session_id FROM visual_session_events WHERE kind GLOB 'session.native_*'`).all(this.hostId, Date.now()) as Array<{ id: string }>;
    const rest=await this.temp.cleanupAbandoned(new Set(activeRows.map(row => row.id)));
    return {removed:[...new Set([...removed,...rest.removed])],skipped:skipped+rest.skipped};
  }

  private eventDetail(raw:string|null,active:boolean):unknown {
    if(!raw)return null;
    try{
      const value=JSON.parse(raw);
      if(!active&&value&&typeof value==="object"){delete value.capabilities;delete value.target_kind;delete value.target;}
      return value;
    }catch{return {state_invalid:true};}
  }

  events(ctx: ToolContext, id: string, generation: number, sinceSeq: number, limit: number) {
    const row = this.row(id);
    this.authorizeBase(row, ctx, generation);
    const rows = this.db.query("SELECT seq,kind,detail_json,created_at FROM visual_session_events WHERE session_id=? AND seq>? ORDER BY seq LIMIT ?").all(id, sinceSeq, Math.min(limit, 100) + 1) as Array<{ seq: number; kind: string; detail_json: string | null; created_at: number }>;
    const page = rows.slice(0, Math.min(limit, 100));
    let active=this.effectiveStatus(row)==="open";
    if(active&&this.watchdog){try{this.sameLease(row,ctx);}catch{active=false;}}
    return {
      session_id: id,
      items: page.map(row => ({ seq: row.seq, kind: row.kind, created_at: nowIso(row.created_at)!, detail: this.eventDetail(row.detail_json, active) })),
      next_seq: page.length ? page[page.length - 1]!.seq : sinceSeq,
      has_more: rows.length > page.length,
    };
  }
}
