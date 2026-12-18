import { VisualWorkerSupervisor } from "./supervisor.ts";
import { ToolError } from "../tools/types.ts";
import type { VisualTempLimits, VisualTempUsage } from "./temp-store.ts";

/** Internal trusted package selection; never part of a public tool schema. */
export interface NativeScanOptions {
  launcherPath: string;
  workerPath: string;
}
export class NativeProfileScanner {
  private readonly worker: VisualWorkerSupervisor;
  private closing=false;
  constructor(readonly root:string,readonly owner:string,private readonly limits:VisualTempLimits,options:NativeScanOptions){
    this.worker=new VisualWorkerSupervisor({nativeLauncherPath:options.launcherPath,
      command:[options.workerPath,root,String(limits.maxSessionBytes),String(limits.maxFilesPerSession),String(limits.maxEntriesPerScan)],
      readyTimeoutMs:5000,requestTimeoutMs:5000,idleTimeoutMs:3_660_000,maxFrameBytes:4096,maxPending:1});
  }
  matchesLimits(limits:VisualTempLimits):boolean{
    return this.limits.maxSessionBytes===limits.maxSessionBytes&&this.limits.maxFilesPerSession===limits.maxFilesPerSession&&
      this.limits.maxEntriesPerScan===limits.maxEntriesPerScan;
  }
  configureReceipt(token:string,path:string):void{
    this.worker.configureDurableReceipt(token,path);
  }
  async scan():Promise<VisualTempUsage>{
    if(this.closing)throw new ToolError("Native storage scanner closing","visual_scan_failed");
    if(this.worker.identity.generation===0)await this.worker.start();
    const raw=await this.worker.request("scan") as Record<string,unknown>;
    if(!raw||typeof raw!=="object"||Array.isArray(raw)||Object.keys(raw).length!==4||
      !["bytes","files","entries"].every(k=>Number.isSafeInteger(raw[k])&&Number(raw[k])>=0)||
      typeof raw.truncated!=="boolean"||Number(raw.entries)>this.limits.maxEntriesPerScan||
      Number(raw.files)>Number(raw.entries)||(!raw.truncated&&(Number(raw.bytes)>this.limits.maxSessionBytes||
        Number(raw.files)>this.limits.maxFilesPerSession||Number(raw.entries)>=this.limits.maxEntriesPerScan)))
      throw new ToolError("Invalid native profile accounting","visual_scan_failed");
    return {bytes:Number(raw.bytes),files:Number(raw.files),limit_bytes:this.limits.maxSessionBytes,
      limit_files:this.limits.maxFilesPerSession,truncated:raw.truncated};
  }
  async close():Promise<void>{
    this.closing=true;
    const generation=this.worker.identity.generation;
    if(!generation)return;
    await this.worker.stop("profile scanner closed");
    if(!this.worker.verifiedNativeTreeStopped(generation))
      throw new ToolError("Native profile scanner termination unverified","worker_termination_unknown");
  }
}
