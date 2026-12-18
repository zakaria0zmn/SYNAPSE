// Windows x64 device authority file boundary. Not called by gateway startup.
// No enrollment, keys, clock, ACL edits, process launches, or SQLite writes.
import { dlopen, FFIType as T, ptr, toArrayBuffer, type Pointer } from "bun:ffi";
import { pinNativeDeviceBoot, pinNativeDeviceClientKey, pinNativeDeviceOwnerReview, pinNativePairedTlsInputs, pinNativeRevocationFile } from "../visual/native-namespace.ts";

export type WindowsRevocationPin = Readonly<{
  directoryIdentity: string; fileIdentity: string;
}>;
const FINGERPRINT=/^[a-f0-9]{16}:[a-f0-9]{32}:[a-f0-9]{16}$/;
const supported=()=>process.platform==="win32" && process.arch==="x64";
const unavailable=()=>Error("Windows device authority unavailable");
function requireProof(ok: unknown): asserts ok { if(!ok) throw unavailable(); }

function link() {
  const {ptr:p,u32:u,u64:h,i32:b}=T;
  const kernel=dlopen("kernel32.dll",{
    GetCurrentProcess:{args:[],returns:h},
    CloseHandle:{args:[h],returns:b},
    LocalFree:{args:[p],returns:p},
  });
  const security=dlopen("advapi32.dll",{
    OpenProcessToken:{args:[h,u,p],returns:b},
    GetTokenInformation:{args:[h,u,p,u,p],returns:b},
    GetSecurityInfo:{args:[h,u,u,p,p,p,p,p],returns:u},
    GetSecurityDescriptorControl:{args:[p,p,p],returns:b},
    IsValidAcl:{args:[p],returns:b},
    GetAclInformation:{args:[p,p,u,u],returns:b},
    GetAce:{args:[p,u,p],returns:b},
    IsValidSid:{args:[p],returns:b},
    EqualSid:{args:[p,p],returns:b},
  });
  return {k:kernel.symbols,s:security.symbols};
}
let libraries: ReturnType<typeof link>|undefined;
function api(){
  requireProof(supported());
  return libraries??=link();
}
const pointer=(address: bigint): Pointer=>{
  requireProof(address>0n && address<=BigInt(Number.MAX_SAFE_INTEGER));
  return Number(address) as Pointer;
};

function ownerTokenSid(): Buffer {
  const {k,s}=api(), out=new BigUint64Array(1), used=Buffer.alloc(4);
  requireProof(s.OpenProcessToken(k.GetCurrentProcess(),0x0008,ptr(out))); // TOKEN_QUERY
  const token=out[0]!;
  try {
    requireProof(!s.GetTokenInformation(token,1,null,0,ptr(used))); // TokenUser
    const length=used.readUInt32LE();
    requireProof(length>=24 && length<=1024);
    const info=Buffer.alloc(length);
    requireProof(s.GetTokenInformation(token,1,ptr(info),length,ptr(used)));
    const base=BigInt(ptr(info)), address=info.readBigUInt64LE();
    requireProof(address>=base+16n && address+8n<=base+BigInt(used.readUInt32LE()) &&
      used.readUInt32LE()<=info.length);
    const offset=Number(address-base);
    const count=info[offset+1]!;
    const size=8+4*count;
    requireProof(info[offset]===1 && count<=15 && offset+size<=used.readUInt32LE() &&
      !!s.IsValidSid(pointer(address)));
    return Buffer.from(info.subarray(offset,offset+size));
  } finally { requireProof(k.CloseHandle(token)); }
}

// Policy is deliberately strict for a dedicated authority folder: current
// process user owns it and is the only principal granted any access. The
// directory ACE must apply to this directory and all inherited children.
function privateOwner(handle: bigint, directory: boolean, owner: Buffer) {
  const {k,s}=api();
  const backing=new BigUint64Array(1), descriptorOwner=new BigUint64Array(1), dacl=new BigUint64Array(1);
  const result=s.GetSecurityInfo(handle,1,0x5,ptr(descriptorOwner),null,ptr(dacl),null,ptr(backing));
  try {
    requireProof(result===0 && backing[0] && descriptorOwner[0] && dacl[0]); // owner+DACL, no NULL ACL
    const descriptorSid=pointer(descriptorOwner[0]!);
    requireProof(s.IsValidSid(descriptorSid) && s.EqualSid(descriptorSid,ptr(owner)));
    const control=Buffer.alloc(2), revision=Buffer.alloc(4);
    requireProof(s.GetSecurityDescriptorControl(pointer(backing[0]!),ptr(control),ptr(revision)));
    if(directory) requireProof((control.readUInt16LE()&0x1000)!==0); // SE_DACL_PROTECTED

    const acl=pointer(dacl[0]!), info=Buffer.alloc(12), out=new BigUint64Array(1);
    requireProof(s.IsValidAcl(acl) && s.GetAclInformation(acl,ptr(info),info.length,2)); // AclSizeInformation
    const bytes=info.readUInt32LE(4);
    requireProof(info.readUInt32LE(0)===1 && bytes>=24 && bytes<=0xffff &&
      s.GetAce(acl,0,ptr(out)) && out[0]===dacl[0]!+8n);
    const ace=Buffer.from(toArrayBuffer(pointer(out[0]!),0,8));
    const flags=ace[1]!, size=ace.readUInt16LE(2);
    requireProof(ace[0]===0 && (directory?flags===3:flags===0 || flags===0x10) &&
      size===8+owner.length && size<=bytes-8 &&
      (ace.readUInt32LE(4)&0x001f01ff)===0x001f01ff);
    const allowed=pointer(out[0]!+8n);
    const sid=Buffer.from(toArrayBuffer(allowed,0,owner.length));
    requireProof(sid[0]===1 && 8+4*sid.readUInt8(1)===owner.length &&
      s.IsValidSid(allowed) && s.EqualSid(allowed,ptr(owner)));
  } finally {
    if(backing[0]) requireProof(!k.LocalFree(pointer(backing[0])));
  }
}

function hold(directory: string) {
  requireProof(supported());
  const owner=ownerTokenSid();
  return pinNativeRevocationFile(directory,(dir,file)=>{
    privateOwner(dir,true,owner);
    privateOwner(file,false,owner);
  });
}

/** Identity observation only for explicit, separately provisioned installation. */
export function inspectProvisionedWindowsRevocationFile(directory: string): WindowsRevocationPin {
  const held=hold(directory);
  try {
    return Object.freeze({ directoryIdentity:held.directoryIdentity,fileIdentity:held.fileIdentity });
  } finally { held.close(); }
}

/** Existing-file open. An absent or mismatching pin must never be bootstrapped here. */
export function openPinnedWindowsRevocationFile(directory: string, expected: WindowsRevocationPin) {
  if(!supported() || typeof expected?.directoryIdentity!=="string" ||
     typeof expected?.fileIdentity!=="string" || !FINGERPRINT.test(expected.directoryIdentity) ||
     !FINGERPRINT.test(expected.fileIdentity)) return null;
  let held: ReturnType<typeof hold>|undefined;
  try {
    held=hold(directory);
    requireProof(held.directoryIdentity===expected.directoryIdentity && held.fileIdentity===expected.fileIdentity);
    return held;
  } catch {
    try { held?.close(); } catch { /* no lease returned */ }
    return null;
  }
}

/** Test-only caller: retain a proven private fixed-layout boot root and both configs. */
export function holdWindowsDeviceBoot(root: string) {
  requireProof(supported());
  const owner=ownerTokenSid();
  return pinNativeDeviceBoot(root,(handle,directory)=>privateOwner(handle,directory,owner));
}

/** Hold a fixed owner-private local review until the management operation finishes. */
export function holdWindowsDeviceOwnerReview(root: string) {
  requireProof(supported());
  const owner=ownerTokenSid();
  return pinNativeDeviceOwnerReview(root,(handle,directory)=>privateOwner(handle,directory,owner));
}

/** Read only the fixed client key leaf using existing owner ACL and retained NTFS handles. */
export function holdWindowsDeviceClientKey(root: string) {
  requireProof(supported());
  const owner=ownerTokenSid();
  return pinNativeDeviceClientKey(root,(handle,directory)=>privateOwner(handle,directory,owner));
}

/** Existing-file, owner-only Windows x64 paired TLS leaf lease. */
export function holdWindowsPairedTlsInputs(root: string, role: "gateway" | "device") {
  requireProof(supported());
  const owner = ownerTokenSid();
  return pinNativePairedTlsInputs(root, role, (handle, directory) => privateOwner(handle, directory, owner));
}
