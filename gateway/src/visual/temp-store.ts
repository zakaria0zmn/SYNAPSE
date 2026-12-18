import { lstat, mkdir, open, opendir, readdir, realpath, rename, rm, rmdir, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { randomBytes } from "node:crypto";
import { abandonNamespace, createNamespace, createProfile, finishNative, NativeStorageBusy, NativeCleanupInventory, withNativeReceipt, type CleanupAuthority, type StoragePin } from "./native-namespace.ts";
import { ToolError } from "../tools/types.ts";
import { NativeProfileScanner, type NativeScanOptions } from "./native-scan.ts";

// This is a single pre-disposition acquisition window, never a mutation retry.
// Only profile-file STATUS_SHARING_VIOLATION gets the longer budget. Reads,
// receipt/control locks and non-sharing failures keep their existing behavior.
const PROFILE_ACQUIRE_BACKOFF=[300,450,600,750,750,750,750,750] as const;
export async function retryNativeCleanupAcquisition(run:(startingDisposition:()=>void)=>void,clock={
  now:()=>performance.now(), wait:(ms:number)=>new Promise<void>(resolve=>setTimeout(resolve,ms)),
}):Promise<void>{
  const started=clock.now();
  let disposing=false, profileConflict:NativeStorageBusy|undefined;
  const startingDisposition=()=>{
    if(profileConflict && clock.now()-started>=6000)throw profileConflict;
    disposing=true;
  };
  for(let attempt=0;;attempt++){
    try{run(startingDisposition);return;}
    catch(e){
      if(disposing||!(e instanceof NativeStorageBusy))throw e;
      const profile=e.area==="profile file";
      if(profile)profileConflict=e;
      const deadline=started+(profile?6000:3000);
      const delay=attempt<5?40*(attempt+1):profile?PROFILE_ACQUIRE_BACKOFF[attempt-5]:undefined;
      if(!delay||clock.now()+delay>=deadline)throw e;
      await clock.wait(delay);
      if(clock.now()>=deadline)throw e;
    }
  }
}

export interface VisualTempLimits {
  maxSessionBytes: number;
  maxFilesPerSession: number;
  maxEntriesPerScan: number;
}
export interface VisualTempUsage {
  bytes: number;
  files: number;
  limit_bytes: number;
  limit_files: number;
  truncated: boolean;
}
interface SessionManifest {
  v: 1;
  owner: string;
  session_id: string;
  generation: number;
  created_at: number;
  purpose: "visual_temp";
}
const SESSION_ID = /^vs_[a-f0-9]{24}$/;
const DEFAULT_LIMITS: VisualTempLimits = {
  maxSessionBytes: 64 * 1024 * 1024,
  maxFilesPerSession: 200,
  maxEntriesPerScan: 500,
};
const DEFAULT_BROWSER_LIMITS:VisualTempLimits={
  maxSessionBytes:128*1024*1024,
  maxFilesPerSession:2048,
  maxEntriesPerScan:4096,
};
// All store instances in this gateway share the same per-session admission lock.
// External writers are not covered by this lock; workers must use bounded output APIs.
const locks = new Map<string, Promise<void>>();
async function serialized<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const previous = locks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>(r => { release = r; });
  locks.set(key, current);
  await previous;
  try { return await fn(); }
  finally { release(); if (locks.get(key) === current) locks.delete(key); }
}
function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException)?.code === "ENOENT";
}
function samePath(a: string, b: string): boolean {
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}
function safeSegment(value: string): string {
  if (!value || value.length > 180 || value === "." || value === ".." ||
      /[\\/:*?"<>|\x00-\x1f]/.test(value) || /[. ]$/.test(value) ||
      /^(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³])(?:\.|$)/i.test(value) ||
      /^\.?session(?:\.|$)/i.test(value) || /^scanner-(?:launch|stop)\.json$/i.test(value)) {
    throw new ToolError("Invalid or reserved visual temporary path segment", "invalid_arguments");
  }
  return value;
}
async function checkedDir(path: string, expectedParent: string): Promise<string> {
  const info = await lstat(path);
  if (!info.isDirectory() || info.isSymbolicLink()) throw new ToolError("Visual temporary ancestor is not a safe directory", "path_not_allowed");
  const actual = await realpath(path);
  if (!samePath(actual, join(expectedParent, basename(path)))) throw new ToolError("Visual temporary ancestor escaped its expected parent", "path_not_allowed");
  return actual;
}
// Shared within the gateway so another store cannot bypass an active scanner.
const nativeScanners=new Map<string,NativeProfileScanner>();
const nativeScanQueue=new Map<string,number>();
export class VisualTempStore {
  private readonly base: string;
  private readonly limits: VisualTempLimits;
  private readonly browserLimits:VisualTempLimits;
  private readonly scanners=nativeScanners;
  private readonly scanQueue=nativeScanQueue;
  constructor(dataDir: string, limits: Partial<VisualTempLimits> = {}, browserLimits:Partial<VisualTempLimits>={},
      private readonly nativeScan?:NativeScanOptions) {
    this.base = resolve(dataDir, "visual-sessions");
    this.limits = { ...DEFAULT_LIMITS, ...limits };
    this.browserLimits={...DEFAULT_BROWSER_LIMITS,...browserLimits};
    if ([...Object.values(this.limits),...Object.values(this.browserLimits)].some(x => !Number.isSafeInteger(x) || x < 1)) throw new ToolError("Invalid visual storage limits", "invalid_arguments");
  }
  private sessionRoot(sessionId: string, generation: number): string {
    if (!SESSION_ID.test(sessionId)) throw new ToolError("Invalid visual session id", "invalid_arguments");
    if (!Number.isSafeInteger(generation) || generation < 1) throw new ToolError("Invalid visual session generation", "invalid_arguments");
    return join(this.base, sessionId, "g" + generation);
  }
  private key(id: string): string { const key = join(this.base,id); return process.platform === "win32" ? key.toLowerCase() : key; }
  private async baseDir(create = false): Promise<string> {
    if (create) await mkdir(dirname(this.base), { recursive: true });
    const parent = await realpath(dirname(this.base));
    if (create) {
      try { await mkdir(this.base); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e; }
    }
    return checkedDir(this.base, parent);
  }
  private async checkedRoot(id: string, generation: number): Promise<string> {
    const root = this.sessionRoot(id,generation);
    const base = await this.baseDir();
    const session = await checkedDir(dirname(root),base);
    return checkedDir(root,session);
  }
  private async manifest(root: string, id: string, generation: number, marker=false): Promise<SessionManifest> {
    const path = marker?join(root,"g"+generation+".cleanup.json"):join(root,"session.json");
    const info = await lstat(path,{bigint:true});
    if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1n || info.size > 4096n) throw new ToolError("Invalid visual temporary manifest", "visual_temp_corrupt");
    const h = await open(path,"r");
    let value: unknown;
    try {
      const current = await h.stat({bigint:true});
      if (!current.isFile() || current.size !== info.size || current.ino !== info.ino || current.dev !== info.dev || current.mtimeNs !== info.mtimeNs || current.nlink !== 1n) throw new Error("manifest changed");
      const b = Buffer.alloc(Number(current.size));
      const {bytesRead} = await h.read(b,0,b.length,0);
      const after = await h.stat({bigint:true});
      if (bytesRead !== b.length || after.size !== current.size || after.mtimeNs !== current.mtimeNs) throw new Error("manifest changed");
      value = JSON.parse(b.toString("utf8"));
    } catch { throw new ToolError("Visual temporary manifest cannot be read", "visual_temp_corrupt"); }
    finally { await h.close(); }
    const m = value as SessionManifest;
    if (!m || m.v !== 1 || m.purpose !== "visual_temp" || m.session_id !== id || m.generation !== generation ||
        typeof m.owner !== "string" || !m.owner || m.owner.length > 1024 ||
        !Number.isSafeInteger(m.created_at) || m.created_at < 0 || m.created_at > Date.now()) {
      throw new ToolError("Visual temporary manifest ownership or identity mismatch","visual_temp_corrupt");
    }
    return m;
  }
  private readonly creations=new Map<string,(pin:string)=>void>();
  async createManaged(id:string,generation:number,owner:string,publish:(pin:string)=>void){
    if(this.creations.has(id))throw new ToolError("Duplicate visual creation","visual_temp_corrupt");
    this.creations.set(id,publish);
    try{return await this.create(id,generation,owner);}
    finally{this.creations.delete(id);}
  }
  abandonManaged(id:string,generation:number,pin:string){
    abandonNamespace(this.base,id,generation,pin);
  }
  acceptReceipt(id:string,generation:number,owner:string,pin:StoragePin,token:string,record:()=>undefined){
    withNativeReceipt(this.base,id,generation,owner,pin,token,record);
  }
  prepareProfile(id:string,generation:number,pin:string,publish:(value:string)=>void){
    createProfile(this.base,id,generation,pin,publish);
  }

  async create(id: string, generation: number, owner: string): Promise<VisualTempUsage> {
    const root = this.sessionRoot(id,generation);
    if (!owner || owner.length > 1024) throw new ToolError("Invalid visual owner","invalid_arguments");
    return serialized(this.key(id),async () => {
      const base = await this.baseDir(true);
      const publish=this.creations.get(id);
      if(publish){
        const manifest:SessionManifest={v:1,owner,session_id:id,generation,created_at:Date.now(),purpose:"visual_temp"};
        createNamespace(base,id,generation,Buffer.from(JSON.stringify(manifest)),publish);
        return this.usage(id,generation);
      }
      const parent = dirname(root);
      try { await mkdir(parent); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e; }
      await checkedDir(parent,base);
      // Do not recreate a generation whose final cleanup is journaled.
      const marker=join(parent,"g"+generation+".cleanup.json");
      if(await lstat(marker).then(()=>true,e=>{if(missing(e))return false;throw e;}))
        throw new ToolError("Visual temporary generation is being cleaned","visual_temp_corrupt");
      // Exclusive creation: never adopt or replace a pre-existing generation.
      await mkdir(root);
      try {
        await this.checkedRoot(id,generation);
        const manifest: SessionManifest = {v:1,owner,session_id:id,generation,created_at:Date.now(),purpose:"visual_temp"};
        await writeFile(join(root,"session.json"),JSON.stringify(manifest),{flag:"wx",mode:0o600});
        return await this.usage(id,generation);
      } catch (e) {
        // Remove only the empty/incomplete directory that this call created.
        try { await this.checkedRoot(id,generation); await rm(root,{recursive:true,force:true}); } catch {}
        throw e;
      }
    });
  }
  async filePath(id: string, generation: number, name: string): Promise<string> {
    safeSegment(name);
    const root = await this.checkedRoot(id,generation);
    await this.manifest(root,id,generation);
    return join(root,name);
  }
  private empty(limits=this.limits): VisualTempUsage {
    return {bytes:0,files:0,limit_bytes:limits.maxSessionBytes,limit_files:limits.maxFilesPerSession,truncated:false};
  }
  async browserUsage(id:string,generation:number):Promise<VisualTempUsage>{
    return this.usage(id,generation,true);
  }
  async usage(id: string, generation: number,browser=false): Promise<VisualTempUsage> {
    if(browser&&this.nativeScan)return this.nativeBrowserUsage(id,generation);
    const limits=browser?this.browserLimits:this.limits;
    const result = this.empty(limits);
    let root: string;
    try { root = await this.checkedRoot(id,generation); }
    catch(e) { if (missing(e)&&!browser) return result; throw e; }
    await this.manifest(root,id,generation);
    let entriesSeen = 0;
    const visit = async (dir: string, depth: number): Promise<void> => {
      if (depth > (browser?24:4)) { result.truncated = true; return; }
      for await (const entry of await opendir(dir)) {
        if (++entriesSeen > limits.maxEntriesPerScan) { result.truncated = true; return; }
        const path = join(dir,entry.name);
        // A live Chromium cache can remove a file between enumeration and stat.
        // Missing entries are not charged; every other error fails closed.
        const info = await lstat(path).catch(e=>{if(browser&&missing(e))return null;throw e;});
        if(!info)continue;
        if (info.isSymbolicLink()) { result.truncated = true; continue; }
        if (info.isDirectory()) {
          try{
            const child = await checkedDir(path,dir);
            await visit(child,depth+1);
          }catch(e){if(!browser||!missing(e))throw e;}
        } else if (info.isFile() && info.nlink === 1) {
          result.files++;
          result.bytes += info.size;
        } else result.truncated = true;
        if (result.truncated || entriesSeen >= limits.maxEntriesPerScan || result.bytes > result.limit_bytes || result.files > result.limit_files) { result.truncated = true; return; }
      }
    };
    await visit(root,0);
    return result;
  }
  private scannerKey(id:string,generation:number):string{return this.key(id)+"/g"+generation;}
  private async nativeBrowserUsage(id:string,generation:number):Promise<VisualTempUsage>{
    this.sessionRoot(id,generation);
    const key=this.scannerKey(id,generation);
    const queued=this.scanQueue.get(key)??0;
    if(queued>=4)throw new ToolError("Native scan queue exhausted","worker_busy");
    this.scanQueue.set(key,queued+1);
    try{
      return await serialized(this.key(id),async()=>{
        const root=await this.checkedRoot(id,generation),m=await this.manifest(root,id,generation);
        const before=await lstat(root,{bigint:true});
        let scanner=this.scanners.get(key);
        if(!scanner){
          if(this.scanners.size>=8)throw new ToolError("Native scanner capacity exhausted","worker_busy");
          const token=randomBytes(16).toString("hex");
          const intent=join(root,"scanner-launch.json"),receipt=join(root,"scanner-stop.json");
          if(await lstat(receipt).then(()=>true,e=>{if(missing(e))return false;throw e;}))
            throw new ToolError("Existing native scanner receipt","worker_busy");
          // Exclusive intent before spawn; no restart/replay after uncertain admission.
          // A failed or interrupted write deliberately quarantines the generation.
          const candidate=new NativeProfileScanner(root,m.owner,this.browserLimits,this.nativeScan!);
          candidate.configureReceipt(token,receipt);
          const h=await open(intent,"wx",0o600);
          try{
            await h.writeFile(JSON.stringify({v:1,token,session_id:id,generation,owner:m.owner,created_at:m.created_at,
              dev:String(before.dev),ino:String(before.ino),birth:String(before.birthtimeNs)}));
            await h.sync();
          }finally{await h.close();}
          scanner=candidate;
          this.scanners.set(key,scanner);
        }
        if(!samePath(scanner.root,root)||scanner.owner!==m.owner||!scanner.matchesLimits(this.browserLimits))
          throw new ToolError("Native scanner ownership or limits changed","visual_temp_corrupt");
        const result=await scanner.scan();
        const afterRoot=await this.checkedRoot(id,generation);
        const after=await lstat(afterRoot,{bigint:true}),owner=await this.manifest(afterRoot,id,generation);
        if(!samePath(root,afterRoot)||before.dev!==after.dev||before.ino!==after.ino||before.birthtimeNs!==after.birthtimeNs||
           m.owner!==owner.owner||m.created_at!==owner.created_at)
          throw new ToolError("Native scanner root changed during accounting","visual_temp_corrupt");
        return result;
      });
    }finally{
      const remaining=(this.scanQueue.get(key)??1)-1;
      if(remaining)this.scanQueue.set(key,remaining);else this.scanQueue.delete(key);
    }
  }
  private async closeScanner(id:string,generation:number,owner:string):Promise<void>{
    const key=this.scannerKey(id,generation),scanner=this.scanners.get(key);
    if(!scanner)return;
    if(scanner.owner!==owner)throw new ToolError("Native scanner ownership mismatch","visual_temp_corrupt");
    await scanner.close();
    this.scanners.delete(key);
  }
  private async readEvidence(path:string,max:number):Promise<Buffer>{
    const before=await lstat(path,{bigint:true});
    const same=(a:typeof before,b:typeof before)=>a.dev===b.dev&&a.ino===b.ino&&a.size===b.size&&
      a.mtimeNs===b.mtimeNs&&a.ctimeNs===b.ctimeNs&&b.nlink===1n&&b.isFile()&&!b.isSymbolicLink();
    if(!before.isFile()||before.isSymbolicLink()||before.nlink!==1n||before.size<1n||before.size>BigInt(max))
      throw new ToolError("Invalid native scanner evidence","worker_termination_unknown");
    const h=await open(path,"r");
    try{
      const current=await h.stat({bigint:true});
      if(!same(before,current))throw new Error("Scanner evidence identity changed");
      const b=Buffer.alloc(Number(current.size));
      let offset=0;
      while(offset<b.length){const r=await h.read(b,offset,b.length-offset,offset);if(!r.bytesRead)break;offset+=r.bytesRead;}
      if(offset!==b.length||!same(current,await h.stat({bigint:true}))||!same(current,await lstat(path,{bigint:true}))||
        !samePath(await realpath(path),path))throw new Error("Scanner evidence changed");
      return b;
    }finally{await h.close();}
  }
  private async scannerProof(root:string,id:string,generation:number,m:SessionManifest):Promise<Buffer|null>{
    const path=join(root,"scanner-launch.json"),receipt=join(root,"scanner-stop.json");
    // Stop the live helper first, but do not infer proof merely from a vanished PID.
    await this.closeScanner(id,generation,m.owner);
    let bytes:Buffer;
    try{bytes=await this.readEvidence(path,4096);}
    catch(e){if(missing(e))return null;throw e;}
    try{
      const v=JSON.parse(bytes.toString("utf8"));
      const info=await lstat(root,{bigint:true});
      if(v?.v!==1||v.session_id!==id||v.generation!==generation||v.owner!==m.owner||v.created_at!==m.created_at||
        v.dev!==String(info.dev)||v.ino!==String(info.ino)||v.birth!==String(info.birthtimeNs)||
        typeof v.token!=="string"||!/^[a-f0-9]{32}$/.test(v.token))throw new Error("Scanner intent mismatch");
      const expected=Buffer.from("SYNAPSE-JOB-EMPTY-V1\n"+v.token+"\n");
      const actual=await this.readEvidence(receipt,expected.length);
      if(!actual.equals(expected))throw new Error("Scanner receipt mismatch");
      if(!samePath(await this.checkedRoot(id,generation),root)||!(await this.readEvidence(path,4096)).equals(bytes))
        throw new Error("Scanner evidence changed");
      return bytes;
    }catch{
      throw new ToolError("Durable scanner termination receipt unavailable or invalid; retaining temporary storage","worker_termination_unknown");
    }
  }
  // A stopped scanner may still be publishing its receipt. Check read-only
  // before committing a single-use cleanup hold. Never accept a missing root.
  async scannerPreflight(id:string,generation:number,owner:string){
    return serialized(this.key(id),async()=>{
      try{
        const root=await this.checkedRoot(id,generation);
        const m=await this.manifest(root,id,generation);
        if(m.owner!==owner)throw new ToolError("Native ownership mismatch; reconciliation required","visual_temp_corrupt");
        return {scanner:await this.scannerProof(root,id,generation,m)};
      }catch(e){
        if(missing(e))return null;
        throw e;
      }
    });
  }
  async cleanup(id: string, generation: number, owner: string, native?:CleanupAuthority): Promise<boolean> {
    this.sessionRoot(id,generation);
    return serialized(this.key(id),async () => {
      const expected=this.sessionRoot(id,generation);
      if(native){
        native.check();
        if(this.scanners.has(this.scannerKey(id,generation)))
          throw new ToolError("Native scanner still active; reconciliation required","worker_termination_unknown");
        const inventory=new NativeCleanupInventory();
        await retryNativeCleanupAcquisition(startingDisposition=>{
          // The hold and receipts are still checked by the original intent
          // on every read-only acquire. finishNative releases handles before
          // any wait and never adopts files changed during the retry.
          native.check();
          const proof:CleanupAuthority={...native,mutate:work=>{startingDisposition();native.mutate(work);}};
          finishNative(this.base,id,generation,proof,inventory);
        });
        return true;
      }
      let parent:string;
      try{parent=await checkedDir(dirname(expected),await this.baseDir());}
      catch(e){if(missing(e)){await this.closeScanner(id,generation,owner);return true;}throw e;}
      const marker=join(parent,"g"+generation+".cleanup.json");
      const pending=await lstat(marker).then(()=>true,e=>{if(missing(e))return false;throw e;});
      if(pending){
        const m=await this.manifest(parent,id,generation,true);
        if(m.owner!==owner)throw new ToolError("Visual temporary manifest ownership mismatch","visual_temp_corrupt");
        await this.closeScanner(id,generation,owner);
        return this.finishCleanup(parent,id,generation,owner);
      }
      let root: string;
      try { root=await this.checkedRoot(id,generation); } catch(e) { if(missing(e)){await this.closeScanner(id,generation,owner);return true;} throw e; }
      const m=await this.manifest(root,id,generation);
      if(m.owner!==owner)throw new ToolError("Visual temporary manifest ownership mismatch","visual_temp_corrupt");
      if(await this.scannerProof(root,id,generation,m))await unlink(join(root,"scanner-launch.json"));
      // Keep ownership evidence until payload removal succeeds. A recursive
      // deletion of the root can otherwise remove the manifest before failing.
      const original=await lstat(root,{bigint:true});
      const confirmRoot=async()=>{
        await this.checkedRoot(id,generation);
        const current=await lstat(root,{bigint:true});
        if(current.dev!==original.dev||current.ino!==original.ino||current.birthtimeNs!==original.birthtimeNs)
          throw new ToolError("Visual temporary root identity changed","path_not_allowed");
      };
      const retry=async(fn:()=>Promise<void>)=>{
        for(let attempt=0;;attempt++){
          await confirmRoot();
          try{await fn();return;}
          catch(error){
            const code=(error as NodeJS.ErrnoException).code;
            if(attempt>=5||!["EBUSY","EPERM","ENOTEMPTY","EACCES"].includes(code??""))throw error;
            await new Promise<void>(resolve=>setTimeout(resolve,100*(attempt+1)));
          }
        }
      };
      // External writers must already be stopped. This does not purport to
      // sandbox a hostile same-user process that changes paths during cleanup.
      for(const name of await readdir(root)){
        if(name==="session.json")continue;
        await retry(async()=>{
          const path=join(root,name);
          const info=await lstat(path).catch(e=>{if(missing(e))return null;throw e;});
          if(!info)return;
          if(info.isDirectory()&&!info.isSymbolicLink())await checkedDir(path,root);
          await rm(path,{recursive:info.isDirectory()&&!info.isSymbolicLink(),force:true,maxRetries:0});
        });
      }
      await confirmRoot();
      await this.manifest(root,id,generation);
      // Atomic same-volume rename: ownership evidence always exists either
      // in the original generation or in its sibling cleanup journal.
      // No payload deletion is permitted when only the journal remains.
      await confirmRoot();
      await rename(join(root,"session.json"),marker);
      return this.finishCleanup(parent,id,generation,owner);
    });
  }

  private async finishCleanup(parent:string,id:string,generation:number,owner:string):Promise<boolean>{
    const marker=join(parent,"g"+generation+".cleanup.json");
    const m=await this.manifest(parent,id,generation,true);
    if(m.owner!==owner)throw new ToolError("Visual temporary manifest ownership mismatch","visual_temp_corrupt");
    for(let attempt=0;;attempt++){
      const currentParent=await checkedDir(dirname(this.sessionRoot(id,generation)),await this.baseDir());
      if(!samePath(currentParent,parent))throw new ToolError("Visual temporary parent identity changed","path_not_allowed");
      let root:string|null;
      try{root=await this.checkedRoot(id,generation);}catch(e){if(!missing(e))throw e;root=null;}
      if(root===null)break;
      // Only an empty directory may be removed in this recovery stage.
      // Unexpected content (including a second manifest) is quarantined.
      if((await readdir(root)).length!==0)throw new ToolError("Interrupted visual cleanup contains unexpected payload","visual_temp_corrupt");
      try{await rmdir(root);break;}
      catch(e){
        if(missing(e))break;
        if(attempt>=5||!["EBUSY","EPERM","EACCES"].includes((e as NodeJS.ErrnoException).code??""))throw e;
        await new Promise<void>(r=>setTimeout(r,100*(attempt+1)));
      }
    }
    await this.manifest(parent,id,generation,true);
    await unlink(marker);
    return true;
  }

  async cleanupAbandoned(active: Set<string>, staleMs=60*60*1000): Promise<{removed:string[];skipped:number}> {
    let base:string;
    try {base=await this.baseDir();}catch(e){if(missing(e))return {removed:[],skipped:0};throw e;}
    const removed:string[]=[];let skipped=0, scanned=0;
    for await(const entry of await opendir(base)){
      if(++scanned>this.limits.maxEntriesPerScan){skipped++;break;}
      if(!entry.isDirectory()||entry.isSymbolicLink()||!SESSION_ID.test(entry.name)||active.has(entry.name)){skipped++;continue;}
      try{
        const session=await checkedDir(join(base,entry.name),base);
        for await(const gen of await opendir(session)){
          if(++scanned>this.limits.maxEntriesPerScan){skipped++;break;}
          const marker=/^g([1-9]\d*)\.cleanup\.json$/.exec(gen.name);
          if(marker&&gen.isFile()&&!gen.isSymbolicLink()){
            try{
              const generation=Number(marker[1]);
              const m=await this.manifest(session,entry.name,generation,true);
              if(Date.now()-m.created_at<staleMs||active.has(entry.name)){skipped++;continue;}
              if(await this.cleanup(entry.name,generation,m.owner))removed.push(entry.name+"/g"+generation);
            }catch{skipped++;}
            continue;
          }
          if(!gen.isDirectory()||gen.isSymbolicLink()||!/^g[1-9]\d*$/.test(gen.name)){skipped++;continue;}
          const generation=Number(gen.name.slice(1));
          try{
            const root=await this.checkedRoot(entry.name,generation);
            const m=await this.manifest(root,entry.name,generation);
            if(Date.now()-m.created_at<staleMs||active.has(entry.name)){skipped++;continue;}
            if(await this.cleanup(entry.name,generation,m.owner))removed.push(entry.name+"/"+gen.name);
          }catch{skipped++;}
        }
      }catch{skipped++;}
    }
    return {removed,skipped};
  }
  async resolveExisting(id:string,generation:number,name:string):Promise<string>{
    const target=await this.filePath(id,generation,name);
    const info=await lstat(target);
    if(!info.isFile()||info.isSymbolicLink()||info.nlink!==1)throw new ToolError("Visual temporary file is not safe","path_not_allowed");
    const actual=await realpath(target);
    if(!samePath(actual,target))throw new ToolError("Visual temporary path escaped its generation","path_not_allowed");
    return actual;
  }
  async reserveFile(id:string,generation:number,name:string,size:number):Promise<string>{
    if(!Number.isSafeInteger(size)||size<0)throw new ToolError("Invalid visual temporary size","invalid_arguments");
    this.sessionRoot(id,generation);
    return serialized(this.key(id),async()=>{
      const target=await this.filePath(id,generation,name);
      const current=await this.usage(id,generation);
      if(current.truncated||current.files+1>current.limit_files||current.bytes+size>current.limit_bytes)throw new ToolError("Visual temporary session quota exceeded","visual_quota_exceeded");
      const h=await open(target,"wx",0o600);
      try { await h.truncate(size); }
      catch(e){await h.close();await unlink(target).catch(()=>{});throw e;}
      await h.close();
      return target;
    });
  }
  async removeFile(id:string,generation:number,name:string):Promise<void>{
    this.sessionRoot(id,generation);
    await serialized(this.key(id),async()=>{
      let target:string;
      try {target=await this.resolveExisting(id,generation,name);}catch(e){if(missing(e))return;throw e;}
      await unlink(target);
    });
  }
}
export function visualTempDirName(path:string):string{return basename(dirname(path));}
