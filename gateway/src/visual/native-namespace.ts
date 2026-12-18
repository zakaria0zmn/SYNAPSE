// Internal Windows x64 ownership boundary. Mirror the visual-create-pin protocol
// through Bun's existing system FFI so a source checkout needs no extra DLL.
// The caller owns an already checked private, local data root and a committed
// creation reservation. No API takes a caller-selected relative path to delete.
import { dlopen, FFIType as T, ptr } from "bun:ffi";
import { createHash } from "node:crypto";
import { ToolError } from "../tools/types.ts";

function guard(ok:unknown):asserts ok {
  if(!ok) throw new ToolError("Native storage identity changed or unavailable; reconciliation required","visual_temp_corrupt");
}
function link(){
  const {ptr:p,u32:u,u64:h,i32:b}=T;
  const kernel=dlopen("kernel32.dll",{
    GetLastError:{args:[],returns:u},
    GetDriveTypeW:{args:[p],returns:u},
    GetVolumeInformationByHandleW:{args:[h,p,u,p,p,p,p,u],returns:b},
    CreateFileW:{args:[p,u,u,p,u,u,p],returns:h},
    CloseHandle:{args:[h],returns:b},
    GetFileType:{args:[h],returns:u},
    GetFileInformationByHandleEx:{args:[h,u,p,u],returns:b},
    GetFinalPathNameByHandleW:{args:[h,p,u,u],returns:u},
    SetFileInformationByHandle:{args:[h,u,p,u],returns:b},
    WriteFile:{args:[h,p,u,p,p],returns:b},
    FlushFileBuffers:{args:[h],returns:b},
    SetFilePointerEx:{args:[h,h,p,u],returns:b},
    ReadFile:{args:[h,p,u,p,p],returns:b},
  });
  const nt=dlopen("ntdll.dll",{
    NtCreateFile:{args:[p,u,p,p,p,u,u,u,u,p,u],returns:b},
    NtQueryInformationFile:{args:[h,p,p,u,u],returns:b},
    NtQueryDirectoryFile:{args:[h,p,p,p,p,p,u,u,u,p,u],returns:b},
  });
  return {...kernel.symbols,...nt.symbols,kernel,nt};
}
let libs: ReturnType<typeof link> | undefined;
function api(){
  guard(process.platform==="win32"&&process.arch==="x64");
  return libs??=link();
}
type Key = {id:string; volume:string; birth:string; size:bigint; revision:string};
type ObjectRef = { handle:bigint; dir:boolean; key:Key };
type Entry = {name:string; dir:boolean; id:string};
type StorageArea = "session"|"generation"|"manifest"|"profile"|"control"|"profile directory"|"profile file";
export type StoragePin = {identity:string; profile:string|null};
export type CleanupAuthority = StoragePin & {
  token:string;
  scanner:Buffer|null;
  check:()=>void;
  mutate:(fn:()=>void)=>void;
};
const hash=(...parts:unknown[])=>createHash("sha256").update(JSON.stringify(parts)).digest("hex");
const wide=(s:string)=>Buffer.from(s+"\0","utf16le");

function key(handle:bigint,dir:boolean):Key{
  const k=api();
  guard(k.GetFileType(handle)===1);
  function query(kind:number,n:number){
    const out=Buffer.alloc(n);
    guard(k.GetFileInformationByHandleEx(handle,kind,ptr(out),n));
    return out;
  }
  const basic=query(0,40), standard=query(1,24), id=query(18,24);
  const attr=basic.readUInt32LE(32),size=standard.readBigInt64LE(8);
  guard((attr&0x401)===0 && !!(attr&16)===dir && !!standard[21]===dir &&
        !standard[20] && standard.readUInt32LE(16)===1 && size>=0n &&
        basic.readBigInt64LE()>0n && id.subarray(8).some(x=>x!==0));
  return {id:id.toString("hex",8),volume:id.toString("hex",0,8),birth:basic.toString("hex",0,8),size,revision:basic.toString("hex",16,32)};
}
function fingerprint(k:Key){return [k.volume,k.id,k.birth].join(":");}

// Root and children deny delete sharing until released. Only a fresh create
// can publish an identity. A later open must match, never bootstrap, that pin.
class Lease {
  private readonly handles=new Set<bigint>();
  private readonly ids=new Set<string>();
  private retain(handle:bigint,dir:boolean):ObjectRef{
    guard(handle!==0n && handle!==0xffffffffffffffffn);
    this.handles.add(handle);
    const k=key(handle,dir);
    guard(!this.ids.has(k.id));
    this.ids.add(k.id);
    return {handle,dir,key:k};
  }
  root(path:string){
    guard(/^[a-zA-Z]:\\/.test(path)&&!path.includes("\0")&&api().GetDriveTypeW(ptr(wide(path.slice(0,3))))===3);
    return this.retain(api().CreateFileW(ptr(wide(path)),0x1000a1,3,null,3,0x02200000,null),true);
  }
  child(parent:ObjectRef,name:string,dir:boolean,mode:"create"|"read"|"remove"|"sqlite-pin"|"boot-read-pin",area?:StorageArea):ObjectRef;
  child(parent:ObjectRef,name:string,dir:boolean,mode:"absent"):void;
  child(parent:ObjectRef,name:string,dir:boolean,mode:"create"|"read"|"remove"|"absent"|"sqlite-pin"|"boot-read-pin",area:StorageArea="control"){
    guard(parent.dir && this.handles.has(parent.handle) && name.length<=255 &&
          name!=="." && name!==".." && name.length && !/[\\/\0:]/.test(name));
    // x64 UNICODE_STRING, OBJECT_ATTRIBUTES, IO_STATUS_BLOCK. One component
    // under a retained handle. No reparse traversal and no path reopening.
    const bytes=wide(name),str=Buffer.alloc(16),attrs=Buffer.alloc(48),io=Buffer.alloc(16),out=Buffer.alloc(8);
    str.writeUInt16LE(bytes.length-2);str.writeUInt16LE(bytes.length,2);str.writeBigUInt64LE(BigInt(ptr(bytes)),8);
    attrs.writeUInt32LE(48);attrs.writeBigUInt64LE(parent.handle,8);attrs.writeBigUInt64LE(BigInt(ptr(str)),16);
    attrs.writeUInt32LE(0x1040,24); // OBJ_DONT_REPARSE | OBJ_CASE_INSENSITIVE
    const create=mode==="create", remove=mode==="remove";
    const sqlitePin=mode==="sqlite-pin", bootReadPin=mode==="boot-read-pin";
    const access=0x100081|(dir?0x20:0)|(remove?0x10000:0)|(create&&!dir?0x2:0)|
      (sqlitePin||bootReadPin?0x20000:0); // READ_CONTROL, not WRITE_DAC
    // Boot files deny write/delete sharing. SQLite and boot directories allow
    // read/write sharing but still cannot be replaced while leased.
    const share=sqlitePin?3:(bootReadPin||dir?1:0);
    const status=api().NtCreateFile(ptr(out),access,ptr(attrs),ptr(io),null,128,share,
      create?2:1,0x20|(dir?1:0x40),null,0);
    // Keep the indirect pointer targets live across the synchronous call.
    // Only after successful disposition + close. Missing on its own never
    // proves cleanup, and a replacement is never adopted or removed.
    if(mode==="absent"&&(status>>>0)===0xc0000034&&bytes.length===str.readUInt16LE(2))return;
    // Sharing violations can outlast a verified tree exit briefly. Only the
    // read-only acquisition phase can raise this; never retry a disposition.
    if(mode==="remove"&&(status>>>0)===0xc0000043)throw new NativeStorageBusy(area);
    if(status!==0)throw new ToolError("Native storage identity changed or unavailable (open "+(status>>>0).toString(16) + "; " + area + "); reconciliation required","visual_temp_corrupt");
    const obj=this.retain(out.readBigUInt64LE(),dir);
    guard(bytes.length===str.readUInt16LE(2));
    guard(mode!=="absent"&&io.readBigUInt64LE(8)===(create?2n:1n)&&obj.key.volume===parent.key.volume);
    return obj;
  }
  remove(obj:ObjectRef){
    guard(this.handles.has(obj.handle)&&fingerprint(key(obj.handle,obj.dir))===fingerprint(obj.key));
    const disposition=Buffer.alloc(4);disposition.writeUInt32LE(1);
    if(!api().SetFileInformationByHandle(obj.handle,4,ptr(disposition),4)) // FileDispositionInfo
      throw new ToolError("Native disposition failed ("+api().GetLastError()+"); reconciliation required","visual_temp_corrupt");
    this.handles.delete(obj.handle);
    guard(api().CloseHandle(obj.handle));
  }
  release(){
    let ok=true;
    for(const h of [...this.handles].reverse())if(!api().CloseHandle(h))ok=false;
    this.handles.clear();guard(ok);
  }
}

function contents(obj:ObjectRef,write?:Buffer){
  const k=api(),n=Buffer.alloc(4);
  if(write){
    guard(obj.key.size===0n&&write.length<=4096&&write.length>0);
    guard(k.WriteFile(obj.handle,ptr(write),write.length,ptr(n),null)&&n.readUInt32LE()===write.length);
    guard(k.FlushFileBuffers(obj.handle));
    const current=key(obj.handle,false);
    guard(fingerprint(current)===fingerprint(obj.key)&&current.size===BigInt(write.length));
    obj.key=current;
  }
  guard(!obj.dir&&obj.key.size>0n&&obj.key.size<=4096n);
  const bytes=Buffer.alloc(Number(obj.key.size));
  guard(k.SetFilePointerEx(obj.handle,0n,null,0)&&k.ReadFile(obj.handle,ptr(bytes),bytes.length,ptr(n),null));
  guard(n.readUInt32LE()===bytes.length&&(!write||write.equals(bytes)));
  return bytes;
}

function checkStreams(obj:ObjectRef){
  const io=Buffer.alloc(16),buf=Buffer.alloc(1024);
  guard(api().NtQueryInformationFile(obj.handle,ptr(io),ptr(buf),buf.length,22)===0);
  const used=Number(io.readBigUInt64LE(8));
  if(obj.dir){guard(!used);return;}
  guard(used>=38&&used<=40&&!buf.readUInt32LE()&&buf.readUInt32LE(4)===14&&
       buf.readBigInt64LE(8)===obj.key.size&&buf.toString("utf16le",24,38)==="::$DATA");
}

// Exactly one FILE_ID_EXTD_DIR_INFORMATION per synchronous call. Bound before
// decoding; require distinct removal targets and a real end-of-directory status.
function children(parent:ObjectRef,max:number){
  const io=Buffer.alloc(16),buf=Buffer.alloc(1024),seen=new Set<string>(),entries:Entry[]=[];
  for(let i=0;i<max+3;i++){
    io.fill(0);
    const status=api().NtQueryDirectoryFile(parent.handle,null,null,null,ptr(io),ptr(buf),buf.length,60,1,null,i===0?1:0);
    const used=Number(io.readBigUInt64LE(8));
    if((status>>>0)===0x80000006&&used===0)return entries;
    if(status!==0)throw new ToolError("Native directory state unavailable ("+(status>>>0).toString(16)+"); reconciliation required","visual_temp_corrupt");
    guard(used>=90&&used<=buf.length&&!buf.readUInt32LE()&&!buf.readUInt32LE(68));
    const n=buf.readUInt32LE(60),attr=buf.readUInt32LE(56);
    guard(n>0&&!(n%2)&&88+n<=used&&used<=95+n&&!(attr&0x400));
    const name=buf.toString("utf16le",88,88+n),dir=!!(attr&16);
    guard(!seen.has(name));seen.add(name);
    if(dir&&(name==="."||name===".."))continue;
    guard(entries.length<max);
    entries.push({name,dir,id:buf.toString("hex",72,88)});
  }
  throw new Error("native storage enumeration incomplete");
}

function withGeneration(base:string,id:string,generation:number,mode:"create"|"read"|"remove",
  manifest:Buffer|undefined, expected:string|undefined,
  fn:(lease:Lease,session:ObjectRef,gen:ObjectRef,file:ObjectRef,pin:string,root:ObjectRef,bytes:Buffer)=>void){
  guard(/^vs_[a-f0-9]{24}$/.test(id)&&Number.isSafeInteger(generation)&&generation>0);
  const lease=new Lease();
  try{
    const root=lease.root(base);
    const session=lease.child(root,id,true,mode,"session");
    const gen=lease.child(session,"g"+generation,true,mode,"generation");
    const file=lease.child(gen,"session.json",false,mode,"manifest");
    const bytes=contents(file,manifest);
    for(const o of [session,gen,file])checkStreams(o);
    const pin=hash("visual-storage-v1",id,generation,...[root,session,gen,file].map(o=>fingerprint(o.key)),bytes.toString("base64"));
    guard(!expected||pin===expected);
    const entries=children(session,1);
    guard(entries.length===1&&entries[0]!.name==="g"+generation&&entries[0]!.id===gen.key.id);
    fn(lease,session,gen,file,pin,root,bytes);
  } finally {lease.release();}
}

export function createNamespace(base:string,id:string,generation:number,manifest:Buffer,publish:(pin:string)=>void){
  withGeneration(base,id,generation,"create",manifest,undefined,(_lease,_session,gen,file,pin)=>{
    const entries=children(gen,1);
    guard(entries.length===1&&entries[0]!.name==="session.json"&&entries[0]!.id===file.key.id);
    publish(pin); // creation handles still live across the independent commit
  });
}

export function createProfile(base:string,id:string,generation:number,identity:string,publish:(value:string)=>void){
  guard(/^[a-f0-9]{64}$/.test(identity));
  withGeneration(base,id,generation,"read",undefined,identity,(lease,_session,gen)=>{
    const profile=lease.child(gen,"browser-temp",true,"create");
    checkStreams(profile);guard(children(profile,0).length===0);
    publish(hash("browser-temp-v1",identity,fingerprint(profile.key)));
  });
}

// A receipt authenticates one launch, not the directory containing it. Keep
// read-only handles to the original namespace, profile and receipt across the
// synchronous SQLite transition. No DELETE access, disposition or new pin.
export function withNativeReceipt(base:string,id:string,generation:number,owner:string,
  storage:StoragePin,token:string,record:()=>undefined){
  guard(typeof storage.identity==="string"&&/^[a-f0-9]{64}$/.test(storage.identity)&&
        typeof storage.profile==="string"&&/^[a-f0-9]{64}$/.test(storage.profile)&&/^[a-f0-9]{32}$/.test(token));
  withGeneration(base,id,generation,"read",undefined,storage.identity,(lease,_session,gen,file,pin,_root,bytes)=>{
    const m=JSON.parse(bytes.toString("utf8"));
    guard(m?.v===1&&m.purpose==="visual_temp"&&m.session_id===id&&m.generation===generation&&
          m.owner===owner&&Number.isSafeInteger(m.created_at)&&m.created_at>=0&&m.created_at<=Date.now());
    const profile=lease.child(gen,"browser-temp",true,"read");
    checkStreams(profile);
    guard(hash("browser-temp-v1",pin,fingerprint(profile.key))===storage.profile);
    const receipt=lease.child(gen,"native-stop.json",false,"read");
    checkStreams(receipt);
    guard(contents(receipt).equals(Buffer.from("SYNAPSE-JOB-EMPTY-V1\n"+token+"\n")));
    const after=key(receipt.handle,false); // retain the write/change-time check as well as the exclusive file handle
    guard(fingerprint(after)===fingerprint(receipt.key)&&after.size===receipt.key.size&&after.revision===receipt.key.revision);
    const entries=children(gen,5);
    for(const [name,obj] of [["session.json",file],["browser-temp",profile],["native-stop.json",receipt]] as const)
      guard(entries.some(e=>e.name===name&&e.dir===obj.dir&&e.id===obj.key.id));
    record();
  });
}

export class NativeStorageBusy extends ToolError {
  constructor(readonly area:StorageArea){super(`Native storage still shared (${area}); reconciliation required`,"visual_temp_corrupt");}
}
// A failed acquisition releases native handles before backoff. Remember each
// already-enumerated identity and reject changes when the same attempt resumes.
type CleanupInventoryChange = "parent_identity"|"entry_identity"|"entry_added"|"entry_removed";
export class NativeCleanupInventoryMismatch extends ToolError {
  constructor(readonly change:CleanupInventoryChange) {
    // Only a closed enum is surfaced. Never disclose profile names or IDs.
    super("Native storage identity changed or unavailable (cleanup inventory: "+change+"); reconciliation required","visual_temp_corrupt");
  }
}
export class NativeCleanupInventory {
  private readonly observed=new Map<string,{identity:string;entries:Map<string,{id:string;dir:boolean}>}>();
  see(path:string,identity:string,entries:readonly {name:string;id:string;dir:boolean}[]){
    const before=this.observed.get(path);
    const current=new Map(entries.map(e=>[e.name,{id:e.id,dir:e.dir}]));
    guard(current.size===entries.length);
    if(!before){this.observed.set(path,{identity,entries:current});return;}
    if(before.identity!==identity)throw new NativeCleanupInventoryMismatch("parent_identity");
    let added=false;
    for(const [name,obj] of current){
      const original=before.entries.get(name);
      if(!original){added=true;continue;}
      if(original.id!==obj.id||original.dir!==obj.dir)throw new NativeCleanupInventoryMismatch("entry_identity");
    }
    if(added)throw new NativeCleanupInventoryMismatch("entry_added");
    if(current.size<before.entries.size)throw new NativeCleanupInventoryMismatch("entry_removed");
  }
}
export function finishNative(base:string,id:string,generation:number,proof:CleanupAuthority,inventory?:NativeCleanupInventory){
  guard(/^[a-f0-9]{64}$/.test(proof.identity));
  withGeneration(base,id,generation,"remove",undefined,proof.identity,(lease,session,gen,file,_pin,root)=>{
    const payload:ObjectRef[]=[];
    const evidence=new Map<string,Buffer>();
    const receipt=(token:string)=>Buffer.from("SYNAPSE-JOB-EMPTY-V1\n"+token+"\n");
    evidence.set("native-stop.json",receipt(proof.token));
    if(proof.scanner){
      evidence.set("scanner-launch.json",proof.scanner);
      evidence.set("scanner-stop.json",receipt(JSON.parse(proof.scanner.toString("utf8")).token));
    }
    const controls:ObjectRef[]=[];
    let remaining=4096;
    function take(parent:ObjectRef,e:Entry){
      guard(--remaining>=0);
      const area=parent===gen?(e.dir?"profile":"control"):(e.dir?"profile directory":"profile file");
      const o=lease.child(parent,e.name,e.dir,"remove",area);
      guard(o.key.id===e.id);checkStreams(o);
      return o;
    }
    function enumerate(parent:ObjectRef,path:string,max:number){
      const entries=children(parent,max);
      inventory?.see(path,fingerprint(parent.key),entries);
      return entries;
    }
    function descend(parent:ObjectRef,path:string,depth:number){
      guard(depth<=32);
      for(const e of enumerate(parent,path,remaining)){
        const o=take(parent,e);
        if(e.dir)descend(o,path+"/"+e.name,depth+1);
        payload.push(o);
      }
    }
    let profileSeen=false,manifestSeen=false;
    for(const e of enumerate(gen,"",5)){
      if(e.name==="session.json"){
        guard(!e.dir&&e.id===file.key.id);manifestSeen=true;
      }else if(e.name==="browser-temp"){
        guard(e.dir&&proof.profile);
        const p=take(gen,e);
        guard(hash("browser-temp-v1",proof.identity,fingerprint(p.key))===proof.profile);
        profileSeen=true;descend(p,"browser-temp",0);payload.push(p);
      }else{
        const expected=evidence.get(e.name);
        guard(!e.dir&&expected);
        const obj=take(gen,e);
        guard(contents(obj).equals(expected));
        evidence.delete(e.name);controls.push(obj);
      }
    }
    guard(manifestSeen&&profileSeen===(proof.profile!==null)&&!evidence.size);
    // All targets were opened relative to the same retained parents before
    // the first disposition. Never unlink by path, retry, or adopt new entries.
    proof.mutate(()=>{
      for(const obj of payload)lease.remove(obj);
      for(const obj of controls)lease.remove(obj);
      const entries=children(gen,1);
      guard(entries.length===1&&entries[0]!.id===file.key.id&&entries[0]!.name==="session.json");
      lease.remove(file);
      guard(!children(gen,0).length);
      lease.remove(gen);
      guard(!children(session,0).length);
      lease.remove(session);
      lease.child(root,id,true,"absent");
    });
  });
}

// Interrupted manager admission, before any worker. Never remove a payload.
export function abandonNamespace(base:string,id:string,generation:number,expected:string){
  withGeneration(base,id,generation,"remove",undefined,expected,(lease,session,gen,file,_pin,root)=>{
    const entries=children(gen,1);
    guard(entries.length===1&&entries[0]!.id===file.key.id&&entries[0]!.name==="session.json");
    lease.remove(file);
    guard(!children(gen,0).length);
    lease.remove(gen);
    guard(!children(session,0).length);
    lease.remove(session);
    lease.child(root,id,true,"absent");
  });
}

// Read-only Windows/x64 qualification boundary. The caller has already
// authorized the canonical project and both registered files. No handles,
// file contents or generic paths are forwarded to a provider.
type HandoffFile = Readonly<{
  root: string; rootDev: bigint; rootIno: bigint;
  path: string; dev: bigint; ino: bigint; size: bigint; sha256: string;
}>;

// Pure response check. The caller cannot inject a volume name or replace
// the system query in withNativeHandoffFiles.
export function assertHandoffNtfs(success: number, name: Buffer) {
  guard(success !== 0 && name.subarray(0, 10).equals(wide("NTFS")));
}

function sameNativeFile(k: Key, dev: bigint, ino: bigint) {
  // Local NTFS only: the stat identity is the volume serial and NTFS file
  // index. Fail closed if this filesystem/runtime uses another mapping.
  const volume = Buffer.from(k.volume, "hex").readBigUInt64LE();
  const id = Buffer.from(k.id, "hex");
  guard((dev === volume || dev === (volume & 0xffffffffn)) && ino > 0n &&
    id.readBigUInt64LE() === ino && id.readBigUInt64LE(8) === 0n);
}

function checkHandoffFile(file: ObjectRef, expected: HandoffFile) {
  const { handle, key: acquired } = file;
  const k = api(), count = Buffer.alloc(4), buffer = Buffer.alloc(64 * 1024);
  const hash = createHash("sha256");
  guard(acquired.size === expected.size && acquired.size > 0n && acquired.size <= 1048576n);
  guard(k.SetFilePointerEx(handle, 0n, null, 0));
  for (let left = Number(acquired.size); left > 0;) {
    const n = Math.min(left, buffer.length);
    guard(k.ReadFile(handle, ptr(buffer), n, ptr(count), null) && count.readUInt32LE() === n);
    hash.update(buffer.subarray(0, n));
    left -= n;
  }
  const after = key(handle, false);
  guard(after.revision === acquired.revision && after.size === acquired.size &&
    fingerprint(after) === fingerprint(acquired) && hash.digest("hex") === expected.sha256);
}

// Hold the full path from the fixed drive root, plus exclusive file reads,
// across the caller's synchronous SQLite transaction (including COMMIT).
// No create, write or delete access. Verify from those same handles, not paths.
export function withNativeHandoffFiles(base: HandoffFile, patch: HandoffFile | null,
  commit: (verify: () => void) => undefined) {
  const lease = new Lease();
  try {
    const root = base.root;
    guard(/^[a-zA-Z]:\\/.test(root) && root.length > 3 && root.length <= 4096);
    const drive = lease.root(root.slice(0, 3));
    // Ask the retained root, not a path which can be remapped. The API takes
    // WCHAR counts. A sentinel makes an absent terminator fail closed.
    const name = Buffer.alloc(261 * 2, 0xff);
    const success = api().GetVolumeInformationByHandleW(
      drive.handle, null, 0, null, null, null, ptr(name), name.length / 2);
    assertHandoffNtfs(success, name);
    const directories = new Map<string, ObjectRef>();
    function open(expected: HandoffFile) {
      guard(expected.root === root && expected.path.startsWith(root + "\\") &&
        expected.path.length <= 4096 && /^[0-9a-f]{64}$/.test(expected.sha256));
      const names = expected.path.slice(3).split("\\");
      guard(names.length <= 32 && names.every(n => n && !/[. ]$/.test(n)));
      const leaf = names.pop()!;
      let parent = drive, path = root.slice(0, 2);
      for (const name of names) {
        path += "\\" + name;
        parent = directories.get(path) ?? lease.child(parent, name, true, "read");
        directories.set(path, parent);
      }
      const project = directories.get(root);
      guard(project);
      sameNativeFile(project.key, expected.rootDev, expected.rootIno);
      const file = lease.child(parent, leaf, false, "read");
      sameNativeFile(file.key, expected.dev, expected.ino);
      checkStreams(file);
      return () => checkHandoffFile(file, expected);
    }
    const verifyBase = open(base), verifyPatch = patch && open(patch);
    let active = true;
    const verify = () => {
      guard(active);
      active = false;
      verifyBase();
      verifyPatch?.();
      for (const obj of directories.values()) {
        guard(fingerprint(key(obj.handle, true)) === fingerprint(obj.key));
      }
    };
    try { guard(commit(verify) === undefined && !active); }
    finally { active = false; }
  } finally { lease.release(); }
}

// Device authority's existing-file lease. Package callers must keep this open
// until their SQLite connection closes. This API has no creation or removal path.
export function pinNativeRevocationFile(directory: string,
  checkPrivate: (directoryHandle: bigint, fileHandle: bigint) => void) {
  guard(process.platform==="win32" && process.arch==="x64");
  guard(/^[a-zA-Z]:\\/.test(directory) && directory.length<208);
  const parts=directory.slice(3).split("\\");
  guard(parts.length<=32 && parts.every(part=>
    /^[a-zA-Z0-9_-][a-zA-Z0-9_. -]{0,149}$/.test(part) && !/[. ]$/.test(part) &&
    !/^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(part)));
  const lease=new Lease();
  const leaf="device-revocations.sqlite";
  const dbPath=directory+"\\"+leaf;
  let open=true;
  try {
    const drive=lease.root(directory.slice(0,3));
    const volume=Buffer.alloc(522,0xff), k=api();
    assertHandoffNtfs(k.GetVolumeInformationByHandleW(
      drive.handle,null,0,null,null,null,ptr(volume),volume.length/2),volume);
    const directories=[drive];
    let dir=drive;
    for(const part of parts){
      dir=lease.child(dir,part,true,"sqlite-pin");
      directories.push(dir);
    }
    const file=lease.child(dir,leaf,false,"sqlite-pin");
    const directoryIdentity=fingerprint(dir.key), fileIdentity=fingerprint(file.key);
    function canonical(obj:ObjectRef, expected:string) {
      const full=Buffer.alloc(520,0xff);
      const count=k.GetFinalPathNameByHandleW(obj.handle,ptr(full),260,0);
      guard(count>0 && count<260 && full.toString("utf16le",0,count*2)==="\\\\?\\"+expected);
    }
    function check(){
      guard(open);
      for(const held of directories) guard(fingerprint(key(held.handle,true))===fingerprint(held.key));
      guard(fingerprint(key(file.handle,false))===fileIdentity);
      canonical(dir,directory);
      canonical(file,dbPath);
      checkPrivate(dir.handle,file.handle);
    }
    check();
    // Do not let a first SQLite open recover or create companion files before
    // separately qualifying that case. Verify rollback journal format by handle.
    for(const suffix of ["-wal","-shm","-journal"]) lease.child(dir,leaf+suffix,false,"absent");
    const header=Buffer.alloc(100), count=Buffer.alloc(4);
    guard(k.SetFilePointerEx(file.handle,0n,null,0) &&
      k.ReadFile(file.handle,ptr(header),header.length,ptr(count),null) &&
      count.readUInt32LE()===header.length &&
      header.subarray(0,16).equals(Buffer.from("SQLite format 3\0")) && header[18]===1 && header[19]===1);
    return Object.freeze({ databasePath:dbPath, directoryIdentity, fileIdentity, check,
      close(){if(open){open=false;lease.release();}} });
  } catch(error) {
    open=false;
    lease.release();
    throw error;
  }
}

// Only the new, fixed disposable cmdServe layout. No creation or path supplied
// by the boot descriptor. The held gateway config permits the existing regular
// readFileSync, without letting another handle overwrite or replace its bytes.
export function pinNativeDeviceBoot(root: string, checkPrivate: (handle: bigint, directory: boolean) => void) {
  guard(process.platform==="win32" && process.arch==="x64");
  guard(/^[a-zA-Z]:\\/.test(root) && root.length<208);
  const parts=root.slice(3).split("\\");
  guard(parts.length<=32 && parts.every(part=>
    /^[a-zA-Z0-9_-][a-zA-Z0-9_. -]{0,149}$/.test(part) && !/[. ]$/.test(part) &&
    !/^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(part)));
  const lease=new Lease();
  let open=true;
  try {
    const drive=lease.root(root.slice(0,3));
    const volume=Buffer.alloc(522,0xff), k=api();
    assertHandoffNtfs(k.GetVolumeInformationByHandleW(
      drive.handle,null,0,null,null,null,ptr(volume),volume.length/2),volume);
    const ancestors=[drive];
    let dir=drive;
    for(const part of parts) {
      dir=lease.child(dir,part,true,"sqlite-pin");
      ancestors.push(dir);
    }
    const own = [["",dir], ...["authority","gateway-data","workspace"].map(name =>
      ["\\"+name,lease.child(dir,name,true,"sqlite-pin")] as const)] as const;
    const files = ["gateway-fixture.json","device-fixture-boot.json"].map(name =>
      ["\\"+name,lease.child(dir,name,false,"boot-read-pin")] as const);

    function exactPath(obj:ObjectRef, expected:string) {
      const full=Buffer.alloc(520,0xff);
      const count=k.GetFinalPathNameByHandleW(obj.handle,ptr(full),260,0);
      guard(count>0 && count<260 && full.toString("utf16le",0,count*2)==="\\\\?\\"+expected);
    }
    function check() {
      guard(open);
      for(const obj of ancestors) guard(fingerprint(key(obj.handle,true))===fingerprint(obj.key));
      for(const [suffix,obj] of own) {
        guard(fingerprint(key(obj.handle,true))===fingerprint(obj.key));
        exactPath(obj,root+suffix);
        checkPrivate(obj.handle,true);
      }
      for(const [suffix,obj] of files) {
        const seen=key(obj.handle,false);
        guard(fingerprint(seen)===fingerprint(obj.key) && seen.size===obj.key.size &&
          seen.revision===obj.key.revision && seen.size>0n && seen.size<=8192n);
        exactPath(obj,root+suffix);
        checkPrivate(obj.handle,false);
      }
    }
    check();
    const descriptor=files[1]![1];
    const bytes=Buffer.alloc(Number(descriptor.key.size)), count=Buffer.alloc(4);
    guard(k.SetFilePointerEx(descriptor.handle,0n,null,0) &&
      k.ReadFile(descriptor.handle,ptr(bytes),bytes.length,ptr(count),null) &&
      count.readUInt32LE()===bytes.length);
    check();
    return Object.freeze({
      descriptor:bytes, check,
      close(){if(open){open=false;lease.release();}},
    });
  } catch(error) {
    open=false;
    lease.release();
    throw error;
  }
}

// New owner-management path only. Keep all root/ancestor/leaf handles
// read-only with delete sharing denied; do not reuse the sterile boot layout.
function holdDeviceManagementDirectory(root: string) {
  guard(process.platform==="win32" && process.arch==="x64");
  guard(/^[a-zA-Z]:\\/.test(root) && root.length<208);
  const parts=root.slice(3).split("\\");
  guard(parts.length<=32 && parts.every(part=>
    /^[a-zA-Z0-9_-][a-zA-Z0-9_. -]{0,149}$/.test(part) && !/[. ]$/.test(part) &&
    !/^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(part)));
  const lease=new Lease();
  try {
    const drive=lease.root(root.slice(0,3));
    const volume=Buffer.alloc(522,0xff), k=api();
    assertHandoffNtfs(k.GetVolumeInformationByHandleW(
      drive.handle,null,0,null,null,null,ptr(volume),volume.length/2),volume);
    const ancestors=[drive];
    let dir=drive;
    for(const part of parts){
      dir=lease.child(dir,part,true,"sqlite-pin");
      ancestors.push(dir);
    }
    const exactPath=(obj:ObjectRef, expected:string)=>{
      const full=Buffer.alloc(520,0xff);
      const count=k.GetFinalPathNameByHandleW(obj.handle,ptr(full),260,0);
      guard(count>0 && count<260 && full.toString("utf16le",0,count*2)==="\\\\?\\"+expected);
    };
    const check=()=>{
      for(const obj of ancestors) guard(fingerprint(key(obj.handle,true))===fingerprint(obj.key));
      exactPath(dir,root);
    };
    check();
    return { lease, dir, exactPath, check, lineage:ancestors.map(obj=>fingerprint(obj.key)) };
  } catch (error) { lease.release(); throw error; }
}

/** Two fixed, privately retained input leaves; there is no generic native filename argument. */
function pinNativeDeviceOwnerLeaf(root: string, leaf: "device-owner-review.json" | "device-client-key.pk8",
    checkPrivate: (handle: bigint, directory: boolean) => void) {
  const primary=holdDeviceManagementDirectory(root);
  const others: ReturnType<typeof holdDeviceManagementDirectory>[]=[];
  let open=true;
  const close=()=>{
    if(!open)return;
    open=false;
    let failed=false;
    for(const held of [...others,primary]) {
      try { held.lease.release(); } catch { failed=true; }
    }
    guard(!failed);
  };
  try {
    const file=primary.lease.child(primary.dir,leaf,false,"boot-read-pin");
    const check=()=>{
      guard(open);
      const owners=[primary,...others];
      for(const owner of owners) owner.check();
      for(const a of owners) for(const b of owners) {
        if(a!==b) guard(!b.lineage.includes(fingerprint(a.dir.key)));
      }
      const seen=key(file.handle,false);
      guard(fingerprint(seen)===fingerprint(file.key) && seen.size===file.key.size &&
        seen.revision===file.key.revision);
      primary.exactPath(file,root+"\\"+leaf);
      checkPrivate(primary.dir.handle,true);
      checkPrivate(file.handle,false);
    };
    check();
    const descriptor=contents(file);
    check();
    return Object.freeze({
      descriptor, check, close,
      bindSeparatedDirectories(authority: string,gateway: string) {
        guard(open && others.length===0);
        others.push(holdDeviceManagementDirectory(authority));
        others.push(holdDeviceManagementDirectory(gateway));
        check();
      },
    });
  } catch(error) { close(); throw error; }
}

export function pinNativeDeviceOwnerReview(root: string, checkPrivate: (handle: bigint, directory: boolean) => void) {
  return pinNativeDeviceOwnerLeaf(root,"device-owner-review.json",checkPrivate);
}

export function pinNativeDeviceClientKey(root: string, checkPrivate: (handle: bigint, directory: boolean) => void) {
  return pinNativeDeviceOwnerLeaf(root,"device-client-key.pk8",checkPrivate);
}

/** Fixed role inputs: a single read-only owner lease, never arbitrary file leaves. */
export function pinNativePairedTlsInputs(root: string, role: "gateway" | "device",
    checkPrivate: (handle: bigint, directory: boolean) => void) {
  guard(role === "gateway" || role === "device");
  const primary = holdDeviceManagementDirectory(root);
  const others: ReturnType<typeof holdDeviceManagementDirectory>[] = [];
  const reviewName = role + "-tls-review.json", keyName = role + "-tls-key.pem";
  let open = true, bound = false, reviewBytes: Buffer | undefined, keyBytes: Buffer | undefined;
  const close = () => {
    if (!open) return;
    open = false;
    keyBytes?.fill(0);
    let failed = false;
    for (const held of [...others, primary].reverse()) {
      try { held.lease.release(); } catch { failed = true; }
    }
    guard(!failed);
  };
  try {
    const reviewFile = primary.lease.child(primary.dir, reviewName, false, "boot-read-pin");
    const keyFile = primary.lease.child(primary.dir, keyName, false, "boot-read-pin");
    function check() {
      guard(open);
      const roots = [primary, ...others];
      for (const held of roots) held.check();
      for (const a of roots) for (const b of roots) {
        if (a !== b) guard(!b.lineage.includes(fingerprint(a.dir.key)));
      }
      checkPrivate(primary.dir.handle, true);
      for (const [file, name] of [[reviewFile, reviewName], [keyFile, keyName]] as const) {
        const current = key(file.handle, false);
        guard(fingerprint(current) === fingerprint(file.key) && current.size === file.key.size &&
          current.size > 0n && current.size <= 4096n && current.revision === file.key.revision);
        primary.exactPath(file, root + "\\" + name);
        checkPrivate(file.handle, false);
        checkStreams(file);
      }
    }
    check();
    return Object.freeze({
      get review() {
        guard(open && bound && reviewBytes);
        return reviewBytes;
      },
      get key() {
        guard(open && bound);
        if (keyBytes) return keyBytes;
        try {
          check();
          const count = Buffer.alloc(4), k = api();
          const secret = keyBytes = Buffer.alloc(Number(keyFile.key.size));
          guard(k.SetFilePointerEx(keyFile.handle, 0n, null, 0) &&
            k.ReadFile(keyFile.handle, ptr(secret), secret.length, ptr(count), null) &&
            count.readUInt32LE() === secret.length);
          check();
          return secret;
        } catch (error) { close(); throw error; }
      },
      check, close,
      bind(authority: string, gateway: string) {
        try {
          guard(open && !bound && others.length === 0);
          others.push(holdDeviceManagementDirectory(authority));
          others.push(holdDeviceManagementDirectory(gateway));
          check();
          reviewBytes = contents(reviewFile);
          check();
          bound = true;
        } catch (error) { close(); throw error; }
      },
    });
  } catch (error) { close(); throw error; }
}
