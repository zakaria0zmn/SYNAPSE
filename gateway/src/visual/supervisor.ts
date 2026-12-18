import { randomUUID } from "node:crypto";
import { isAbsolute } from "node:path";
import { ToolError } from "../tools/types.ts";

export interface VisualWorkerOptions {
  command: string[];
  /** Trusted packaged executable. Never accept this path from a public tool. */
  nativeLauncherPath?: string;
  cwd?: string;
  env?: Record<string, string>;
  readyTimeoutMs?: number;
  requestTimeoutMs?: number;
  idleTimeoutMs?: number;
  maxFrameBytes?: number;
  maxPending?: number;
}

interface Pending {
  id: string;
  method: string;
  resolve: (value: unknown) => void;
  reject: (error: unknown) => void;
  timer: ReturnType<typeof setTimeout>;
  abort?: AbortSignal;
  onAbort?: () => void;
}

interface WorkerMessage {
  v?: unknown;
  id?: unknown;
  event?: unknown;
  ok?: unknown;
  result?: unknown;
  error?: unknown;
  worker_id?: unknown;
  pid?: unknown;
}

const DEFAULTS = {
  readyTimeoutMs: 10_000,
  requestTimeoutMs: 30_000,
  idleTimeoutMs: 60_000,
  maxFrameBytes: 1024 * 1024,
  maxPending: 16,
};

function boundedText(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 && value.length <= 512 ? value : null;
}

/**
 * Bounded line-oriented supervisor for an owned visual worker.
 *
 * The worker must send exactly one ready event before requests are admitted. All
 * requests are correlated by id. A malformed, oversized, timed-out or aborted
 * exchange terminates the owned process tree, because an observation worker may
 * still be holding a captured frame or a browser session after a timeout.
 *
 * This class intentionally does not expose a generic shell or arbitrary tool
 * dispatch. The caller supplies a fixed executable and argv.
 */
export class VisualWorkerSupervisor {
  private readonly options: Required<Pick<VisualWorkerOptions, "readyTimeoutMs" | "requestTimeoutMs" | "idleTimeoutMs" | "maxFrameBytes" | "maxPending">> & VisualWorkerOptions;
  private proc: ReturnType<typeof Bun.spawn> | null = null;
  private state: "idle" | "starting" | "ready" | "stopping" | "stopped" | "failed" = "idle";
  private workerId: string | null = null;
  private generation = 0;
  private pending = new Map<string, Pending>();
  private nextId = 1;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private stderrTail = "";
  private readAbort: AbortController | null = null;
  private stopPromise: Promise<void> | null = null;
  private readySeen = false;
  private nativeToken: string | null = null;
  private nativePid: number | null = null;
  private nativeProofGeneration: number | null = null;
  private durableReceipt: Readonly<{token:string;path:string}> | null = null;

  constructor(options: VisualWorkerOptions) {
    if (!options.command.length) throw new ToolError("Visual worker command is required", "invalid_arguments");
    if(options.nativeLauncherPath!==undefined &&
        (process.platform!=="win32"||!isAbsolute(options.nativeLauncherPath)||!isAbsolute(options.command[0]!)))
      throw new ToolError("Native launcher and worker require absolute Windows paths","invalid_arguments");
    this.options = { ...DEFAULTS, ...options };
    for(const k of ["readyTimeoutMs","requestTimeoutMs","idleTimeoutMs","maxFrameBytes","maxPending"] as const){
      if(!Number.isSafeInteger(this.options[k])||this.options[k]<1)throw new ToolError("Invalid visual worker limit: "+k,"invalid_arguments");
    }
  }

  get defaultRequestTimeoutMs():number {return this.options.requestTimeoutMs;}

  get status(): string {
    return this.state;
  }

  get identity(): { worker_id: string | null; generation: number; pid: number | null } {
    return { worker_id: this.workerId, generation: this.generation, pid: this.options.nativeLauncherPath ? this.nativePid : (this.proc?.pid ?? null) };
  }

  /** Root exit alone is not a native job-empty receipt. */
  verifiedNativeTreeStopped(generation:number):boolean {
    return this.options.nativeLauncherPath!==undefined&&this.nativeProofGeneration===generation;
  }

  get launcherPid():number|null {
    return this.options.nativeLauncherPath ? (this.proc?.pid??null) : null;
  }

  /** Internal only: a single-use launch intent persisted by the session manager. */
  configureDurableReceipt(token:string,path:string):void {
    if(!this.options.nativeLauncherPath||this.state!=="idle"||this.generation!==0||this.durableReceipt||
       !/^[a-f0-9]{32}$/.test(token)||!isAbsolute(path))
      throw new ToolError("Invalid durable native launch configuration","invalid_arguments");
    this.durableReceipt=Object.freeze({token,path});
  }

  async start(): Promise<void> {
    if(this.durableReceipt&&this.generation!==0)throw new ToolError("Durable native launch is single-use","worker_busy");
    if (this.state === "ready" && this.proc?.exitCode === null) return;
    if (this.stopPromise || this.proc) throw new ToolError("Previous visual worker has not stopped","worker_busy");
    if (this.state === "starting") throw new ToolError("Visual worker is already starting", "worker_busy");
    if (this.state === "stopping") throw new ToolError("Visual worker is stopping", "worker_busy");
    this.state = "starting";
    this.generation++;
    this.workerId = null;
    this.stderrTail = "";
    this.readySeen = false;
    this.nativePid=null;
    this.nativeProofGeneration=null;
    this.nativeToken=this.options.nativeLauncherPath?(this.durableReceipt?.token??randomUUID().replaceAll("-","")):null;
    const command=this.options.nativeLauncherPath
      ? [this.options.nativeLauncherPath,this.durableReceipt?"run-receipt":"run",String(process.pid),this.nativeToken!,
         ...(this.durableReceipt?[this.durableReceipt.path]:[]),"--",...this.options.command]
      : this.options.command;
    let proc: ReturnType<typeof Bun.spawn>;
    try { proc = Bun.spawn({
      cmd: command,
      // Native launcher owns containment and observes the original gateway handle.
      // It must survive parent-only failure long enough to publish job-empty proof.
      ...(this.durableReceipt ? { detached: true } : {}),
      ...(this.options.cwd ? { cwd: this.options.cwd } : {}),
      ...(this.options.env ? { env: { ...process.env, ...this.options.env } } : {}),
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      windowsHide: true,
    }); } catch(error){this.state="failed";throw error;}
    this.proc = proc;
    const ready = this.waitReady(proc);
    this.readAbort = new AbortController();
    void this.readStdout(proc, this.readAbort.signal);
    void this.readStderr(proc, this.readAbort.signal);
    void proc.exited.then(code=>{
      if(this.proc===proc && (this.state==="starting"||this.state==="ready"))void this.fail("Visual worker exited unexpectedly ("+code+")");
    }).catch(()=>{});
    try {
      await ready;
      if(this.proc!==proc || this.state!=="starting" || proc.exitCode!==null)throw new ToolError("Visual worker stopped during readiness","worker_start_failed");
      this.state = "ready";
      this.armIdle();
    } catch (error) {
      if(this.proc===proc||this.stopPromise)await this.stop("startup failed");
      throw error;
    }
  }

  private async waitReady(proc: ReturnType<typeof Bun.spawn>): Promise<void> {
    const timeout = setTimeout(() => this.abortStartup("visual worker did not acknowledge readiness"), this.options.readyTimeoutMs);
    try {
      const message = await new Promise<WorkerMessage>((resolve, reject) => {
        const onLine = (line: WorkerMessage) => {
          if (line.event === "ready") resolve(line);
          else reject(new ToolError("Visual worker sent an unexpected startup message", "worker_protocol_error"));
        };
        this.readyWaiter = { resolve, reject, onLine };
        proc.exited.then(code => {
          if (this.proc===proc && this.readyWaiter) reject(new ToolError(`Visual worker exited before readiness (${code})`, "worker_start_failed"));
        }).catch(() => {});
      });
      if (message.v !== 1) throw new ToolError("Visual worker protocol version is unsupported", "worker_protocol_error");
      const workerId = boundedText(message.worker_id);
      if (!workerId) throw new ToolError("Visual worker identity is missing", "worker_protocol_error");
      this.workerId = workerId;
    } finally {
      clearTimeout(timeout);
      if(this.proc===proc)this.readyWaiter = null;
    }
  }

  private readyWaiter: { resolve: (value: WorkerMessage) => void; reject: (error: unknown) => void; onLine: (line: WorkerMessage) => void } | null = null;

  private abortStartup(reason: string): void {
    if (this.readyWaiter) this.readyWaiter.reject(new ToolError(reason, "worker_start_failed"));
  }

  private async readStdout(proc: ReturnType<typeof Bun.spawn>, signal: AbortSignal): Promise<void> {
    const stream = proc.stdout;
    if (!(stream instanceof ReadableStream)) {
      await this.fail("Visual worker stdout pipe is unavailable");
      return;
    }
    const reader = stream.getReader();
    const decoder = new TextDecoder("utf-8",{fatal:true});
    let buffer = "";
    try {
      while (!signal.aborted) {
        const { value, done } = await reader.read();
        if(signal.aborted||this.proc!==proc)return;
        if (done) {
          if(this.state==="ready"||this.state==="starting")await this.fail("Visual worker stdout closed");
          return;
        }
        const chunk = decoder.decode(value, { stream: true });
        buffer += chunk;
        let newline = buffer.indexOf("\n");
        while (newline >= 0) {
          const line = buffer.slice(0, newline).replace(/\r$/, "");
          buffer = buffer.slice(newline + 1);
          if (Buffer.byteLength(line) > this.options.maxFrameBytes) {
            await this.fail("Visual worker frame exceeded the size limit");
            return;
          }
          if (line) this.consume(line);
          if(signal.aborted||this.proc!==proc)return;
          newline = buffer.indexOf("\n");
        }
        if (Buffer.byteLength(buffer)>this.options.maxFrameBytes) {
          await this.fail("Visual worker output exceeded the bounded protocol budget");
          return;
        }
      }
    } catch (error) {
      if (!signal.aborted && this.proc===proc) await this.fail(`Visual worker stdout failed: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      reader.releaseLock();
    }
  }

  private async readStderr(proc: ReturnType<typeof Bun.spawn>, signal: AbortSignal): Promise<void> {
    const stream = proc.stderr;
    if (!(stream instanceof ReadableStream)) return;
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    try {
      while (!signal.aborted) {
        const { value, done } = await reader.read();
        if (done) break;
        if(signal.aborted||this.proc!==proc)return;
        this.stderrTail = (this.stderrTail + decoder.decode(value, { stream: true })).slice(-4096);
      }
    } catch {
      // stderr is diagnostic only
    } finally {
      reader.releaseLock();
    }
  }

  private consume(line: string): void {
    let message: WorkerMessage;
    try {
      message = JSON.parse(line) as WorkerMessage;
    } catch {
      void this.fail("Visual worker sent malformed JSON");
      return;
    }
    if (!message || typeof message !== "object" || Array.isArray(message) || message.v!==1) {
      void this.fail("Visual worker protocol version or message shape is invalid");
      return;
    }
    if(message.event==="launcher_ready"&&this.options.nativeLauncherPath&&this.state==="starting"&&
       this.nativePid===null&&!this.readySeen&&Number.isSafeInteger(message.pid)&&Number(message.pid)>0&&
       Object.keys(message).every(k=>["v","event","pid"].includes(k))){
      this.nativePid=Number(message.pid);
      return;
    }
    if (message.event === "ready" && this.readyWaiter && this.state==="starting" && !this.readySeen &&
        (!this.options.nativeLauncherPath||this.nativePid!==null) &&
        boundedText(message.worker_id) && Object.keys(message).every(k=>["v","event","worker_id"].includes(k))) {
      this.readySeen=true;
      this.readyWaiter.onLine(message);
      return;
    }
    if (this.state!=="ready" || typeof message.id !== "string" || typeof message.ok!=="boolean" ||
        !Object.keys(message).every(k=>["v","id","ok","result","error"].includes(k)) ||
        (message.ok ? !Object.hasOwn(message,"result") || Object.hasOwn(message,"error") :
          !message.error || typeof message.error!=="object" || Array.isArray(message.error) || Object.hasOwn(message,"result"))) {
      void this.fail("Visual worker response shape is invalid");
      return;
    }
    const pending = this.pending.get(message.id);
    if (!pending) {void this.fail("Visual worker response has unknown correlation id");return;}
    this.pending.delete(message.id);
    clearTimeout(pending.timer);
    if (pending.abort && pending.onAbort) pending.abort.removeEventListener("abort", pending.onAbort);
    this.armIdle();
    if (message.ok === true) {
      pending.resolve(message.result);
    } else {
      const error = message.error && typeof message.error === "object" ? message.error as Record<string, unknown> : {};
      pending.reject(new ToolError(
        typeof error.message === "string" ? error.message.slice(0, 512) : "Visual worker operation failed",
        typeof error.code === "string" ? error.code : "worker_operation_failed",
      ));
    }
  }

  async request(method: string, params: Record<string, unknown> = {}, opts: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<unknown> {
    if (this.state !== "ready" || !this.proc || this.proc.exitCode!==null) throw new ToolError("Visual worker is not ready", "worker_unavailable");
    const proc=this.proc;
    if (!/^[a-z][a-z0-9_.-]{0,63}$/.test(method)) throw new ToolError("Invalid visual worker method", "invalid_arguments");
    if (this.pending.size >= this.options.maxPending) throw new ToolError("Visual worker request queue is full", "worker_busy");
    opts.signal?.throwIfAborted();
    const id = String(this.nextId++);
    const payload = JSON.stringify({ v: 1, id, method, params });
    if (Buffer.byteLength(payload) > this.options.maxFrameBytes) throw new ToolError("Visual worker request exceeds the frame limit", "worker_frame_too_large");
    const requestedTimeout=opts.timeoutMs??this.options.requestTimeoutMs;
    if(!Number.isSafeInteger(requestedTimeout)||requestedTimeout<1)throw new ToolError("Invalid worker request deadline","invalid_arguments");
    if(this.idleTimer)clearTimeout(this.idleTimer);
    this.idleTimer=null;
    const timeoutMs = Math.max(100, Math.min(requestedTimeout, 120_000));
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if(!this.pending.delete(id))return;
        if(pending.abort&&pending.onAbort)pending.abort.removeEventListener("abort",pending.onAbort);
        reject(new ToolError(`Visual worker request timed out after ${timeoutMs} ms`, "worker_timeout"));
        void this.fail("Visual worker request deadline exceeded");
      }, timeoutMs);
      const pending: Pending = { id, method, resolve, reject, timer };
      if (opts.signal) {
        pending.abort = opts.signal;
        pending.onAbort = () => {
          if (!this.pending.delete(id)) return;
          clearTimeout(timer);
          reject(new ToolError("Visual worker request was cancelled", "worker_cancelled"));
          void this.fail("Visual worker request was cancelled");
        };
        opts.signal.addEventListener("abort", pending.onAbort, { once: true });
      }
      this.pending.set(id, pending);
      if(opts.signal?.aborted){pending.onAbort?.();return;}
      void this.write(proc,payload).catch(error => {
        if (this.pending.delete(id)) {
          clearTimeout(timer);
          if(pending.abort&&pending.onAbort)pending.abort.removeEventListener("abort",pending.onAbort);
          reject(error);
        }
        if(this.proc===proc)void this.fail("Visual worker write failed");
      });
    });
  }

  private async write(proc:ReturnType<typeof Bun.spawn>,payload: string): Promise<void> {
    if(this.proc!==proc||this.state!=="ready")throw new ToolError("Visual worker changed before dispatch","worker_unavailable");
    const stdin = proc.stdin;
    if (!stdin || typeof stdin === "number") throw new ToolError("Visual worker stdin is unavailable", "worker_unavailable");
    await stdin.write(payload + "\n");
    await stdin.flush();
  }

  private armIdle(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    if (this.state !== "ready" || this.pending.size!==0) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.pending.size === 0) void this.stop("idle timeout").catch(error=>this.log("idle termination unverified: "+String(error)));
    }, this.options.idleTimeoutMs);
    this.idleTimer.unref?.();
  }

  async fail(reason: string): Promise<void> {
    if (this.state === "stopped" || this.state === "failed" || this.state==="stopping") return;
    const generation=this.generation;
    this.log(`visual worker fault: ${reason}`);
    try { await this.stop(reason); }
    catch(error){this.log("termination not verified: "+(error instanceof Error?error.message:String(error)));return;}
    if(this.generation===generation&&this.status==="stopped")this.state="failed";
  }

  private log(message: string): void {
    // Keep diagnostics bounded; never include worker payloads.
    this.stderrTail = (this.stderrTail + `\n[supervisor] ${message}`).slice(-4096);
  }

  async stop(reason = "closed"): Promise<void> {
    if(this.stopPromise)return this.stopPromise;
    if(this.state==="stopped"&&!this.proc)return;
    const task=this.stopOwned(reason);
    this.stopPromise=task;
    try{await task;}finally{if(this.stopPromise===task)this.stopPromise=null;}
  }

  private async stopOwned(reason:string):Promise<void>{
    this.state = "stopping";
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
    this.readAbort?.abort();
    this.readAbort = null;
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      if (pending.abort && pending.onAbort) pending.abort.removeEventListener("abort", pending.onAbort);
      pending.reject(new ToolError(`Visual worker stopped: ${reason}`, "worker_stopped"));
    }
    this.pending.clear();
    if (this.readyWaiter) this.readyWaiter.reject(new ToolError(`Visual worker stopped: ${reason}`, "worker_stopped"));
    this.readyWaiter = null;
    const proc = this.proc;
    this.workerId=null;
    if(proc&&this.options.nativeLauncherPath){
      await this.stopNative(proc);
      this.nativePid=null;
      this.nativeToken=null;
      this.proc=null;
      this.state="stopped";
      return;
    }
    if (proc) {
      // Do not use a stale numeric PID after the root has exited. This remains
      // best-effort tree termination until real Job Object containment is integrated.
      const pending=()=>proc.exitCode===null && !(process.platform==="linux"&&proc.signalCode!=null);
      if(pending()){
        try {
          if (process.platform === "win32") {
            const kill=Bun.spawn(["taskkill","/PID",String(proc.pid),"/T","/F"],{stdout:"ignore",stderr:"ignore",windowsHide:true});
            let timer:ReturnType<typeof setTimeout>|undefined;
            try{await Promise.race([kill.exited,new Promise<void>(resolve=>{timer=setTimeout(()=>{try{kill.kill();}catch{}resolve();},3000);})]);}
            finally{if(timer)clearTimeout(timer);}
          }
          if(pending())proc.kill();
        } catch {try{if(pending())proc.kill();}catch{}}
      }
      let timer:ReturnType<typeof setTimeout>|undefined;
      let exit:number|void;
      try{exit=await Promise.race([proc.exited,new Promise<void>(resolve=>{timer=setTimeout(resolve,5000);})]);}
      finally{if(timer)clearTimeout(timer);}
      // Linux Bun can resolve exited on SIGTERM with exitCode still null. Only a
      // settled child exit plus its signal counts; a timeout or kill request cannot.
      // This is root exit only. The session still requires separate tree proof.
      const signalledExit=process.platform==="linux"&&Number.isInteger(exit)&&proc.signalCode!=null;
      if(proc.exitCode===null&&!signalledExit){this.state="failed";throw new ToolError("Visual worker termination not verified","worker_termination_unknown");}
    }
    this.proc=null;
    this.state = "stopped";
  }

  private async stopNative(proc:ReturnType<typeof Bun.spawn>):Promise<void>{
    // A separate short-lived helper signals only this random named event.
    // Never use taskkill in native mode. Job ownership is the native launcher's.
    const deadline=Date.now()+1500;
    while(proc.exitCode===null&&Date.now()<deadline){
      let helper:ReturnType<typeof Bun.spawn>|undefined;
      let timer:ReturnType<typeof setTimeout>|undefined;
      try{
        helper=Bun.spawn([this.options.nativeLauncherPath!,"stop",this.nativeToken!],{stdout:"ignore",stderr:"ignore",windowsHide:true});
        const code=await Promise.race([helper.exited,new Promise<number>(resolve=>{
          timer=setTimeout(()=>{try{helper?.kill();}catch{}resolve(-1);},500);
        })]);
        if(code===0)break;
      }catch(error){this.log("native stop signal failed: "+String(error));}
      finally{if(timer)clearTimeout(timer);}
      if(proc.exitCode===null)await Bun.sleep(30);
    }
    let timer:ReturnType<typeof setTimeout>|undefined;
    try{await Promise.race([proc.exited,new Promise<void>(resolve=>{timer=setTimeout(resolve,6500);})]);}
    finally{if(timer)clearTimeout(timer);}
    if(proc.exitCode===0){
      this.nativeProofGeneration=this.generation;
      return;
    }
    // Kill-on-close may still contain the tree, but without a native empty-job
    // receipt we cannot authorize storage deletion or reuse this supervisor.
    if(proc.exitCode===null){
      try{proc.kill();}catch{}
      let wait:ReturnType<typeof setTimeout>|undefined;
      try{await Promise.race([proc.exited,new Promise<void>(r=>{wait=setTimeout(r,1000);})]);}
      finally{if(wait)clearTimeout(wait);}
    }
    this.state="failed";
    throw new ToolError("Native worker job termination was not verified","worker_termination_unknown");
  }

  diagnostics(): { status: string; worker_id: string | null; generation: number; pending: number; stderr_tail: string } {
    return {
      status: this.state,
      worker_id: this.workerId,
      generation: this.generation,
      pending: this.pending.size,
      stderr_tail: this.stderrTail.slice(-1024),
    };
  }
}

export function newWorkerRequestId(): string {
  return randomUUID();
}
