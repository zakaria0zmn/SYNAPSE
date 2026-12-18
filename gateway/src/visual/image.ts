import { createHash } from "node:crypto";
import { lstat, open, realpath } from "node:fs/promises";
import { basename } from "node:path";
import { within } from "../util/paths.ts";
import { isSecretFile } from "../projects/detect.ts";
import { resolveToolTarget, ToolError, type ToolContext, type ToolResult } from "../tools/types.ts";

export const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
export const DEFAULT_IMAGE_BYTES = 4 * 1024 * 1024;
const MAX_PIXELS=16_777_216;
function dimensions(w:number,h:number):boolean{return w>0&&h>0&&w<=8192&&h<=8192&&w*h<=MAX_PIXELS;}
const PNG=Buffer.from([137,80,78,71,13,10,26,10]);
const crcTable=Uint32Array.from({length:256},(_,n)=>{let c=n;for(let i=0;i<8;i++)c=(c>>>1)^((c&1)?0xedb88320:0);return c>>>0;});
function crc32(b:Buffer,start:number,end:number):number{let c=0xffffffff;for(let i=start;i<end;i++)c=(c>>>8)^crcTable[(c^b[i]!)&255]!;return (c^0xffffffff)>>>0;}
function png(b:Buffer):boolean{
 if(b.length<45||!b.subarray(0,8).equals(PNG))return false;
 let pos=8, chunks=0, data=false, endedData=false;
 while(pos+12<=b.length&&++chunks<=10000){
  const n=b.readUInt32BE(pos), end=pos+12+n;
  if(end>b.length)return false;
  const type=b.toString("ascii",pos+4,pos+8);
  if(!/^[A-Za-z]{4}$/.test(type)||crc32(b,pos+4,end-4)!==b.readUInt32BE(end-4))return false;
  if(chunks===1){
   if(type!=="IHDR"||n!==13||!dimensions(b.readUInt32BE(pos+8),b.readUInt32BE(pos+12)))return false;
   const depth=b[pos+16]!,color=b[pos+17]!;
   const allowed:Record<number,number[]>={0:[1,2,4,8,16],2:[8,16],3:[1,2,4,8],4:[8,16],6:[8,16]};
   if(!allowed[color]?.includes(depth)||b[pos+18]!==0||b[pos+19]!==0||b[pos+20]!>1)return false;
  }else if(type==="IHDR"||type==="acTL"||type==="fcTL"||type==="fdAT")return false;
  if(type==="IDAT"){if(endedData)return false;data ||= n>0;}
  else if(data)endedData=true;
  if(type==="IEND")return n===0&&data&&end===b.length;
  pos=end;
 }
 return false;
}
function jpeg(b:Buffer):boolean{
 if(b.length<16||b[0]!==255||b[1]!==216||b[b.length-2]!==255||b[b.length-1]!==217)return false;
 let p=2, frame=false;
 while(p+4<=b.length){
  if(b[p++]!==255)return false;
  while(b[p]===255)p++;
  const marker=b[p++]!;
  if(marker===217||marker===216||marker===0||marker===1||(marker>=208&&marker<=215))return false;
  if(p+2>b.length)return false;
  const len=b.readUInt16BE(p);if(len<2||p+len>b.length-2)return false;
  if([192,193,194,195,197,198,199,201,202,203,205,206,207].includes(marker)){
   if(len<8||!dimensions(b.readUInt16BE(p+5),b.readUInt16BE(p+3)))return false;
   frame=true;
  }
  if(marker===218)return frame&&len>=6&&p+len<b.length-2;
  p+=len;
 }
 return false;
}
function gif(b:Buffer):boolean{
 if(b.length<14||!["GIF87a","GIF89a"].includes(b.toString("ascii",0,6)))return false;
 const w=b.readUInt16LE(6),h=b.readUInt16LE(8);
 if(!dimensions(w,h))return false;
 let p=13, frames=0,totalPixels=0;
 if(b[10]!&128)p+=3*(2**((b[10]!&7)+1));
 const blocks=():boolean=>{while(p<b.length){const n=b[p++]!;if(n===0)return true;p+=n;if(p>b.length)return false;}return false;};
 while(p<b.length){
  const marker=b[p++]!;
  if(marker===59)return frames>0&&p===b.length;
  if(marker===33){if(p>=b.length)return false;p++;if(!blocks())return false;continue;}
  if(marker!==44||p+9>b.length)return false;
  const x=b.readUInt16LE(p),y=b.readUInt16LE(p+2),fw=b.readUInt16LE(p+4),fh=b.readUInt16LE(p+6),flags=b[p+8]!;
  if(!dimensions(fw,fh)||x+fw>w||y+fh>h||++frames>64||(totalPixels+=fw*fh)>MAX_PIXELS)return false;
  p+=9;if(flags&128)p+=3*(2**((flags&7)+1));
  if(p>=b.length||b[p]!<2||b[p]!>8)return false;p++;
  if(!blocks())return false;
 }
 return false;
}
function webp(b:Buffer):boolean{
 if(b.length<20||b.toString("ascii",0,4)!=="RIFF"||b.toString("ascii",8,12)!=="WEBP"||b.readUInt32LE(4)+8!==b.length)return false;
 let p=12,image=false,canvas:[number,number]|null=null;
 while(p+8<=b.length){
  const t=b.toString("ascii",p,p+4),n=b.readUInt32LE(p+4),s=p+8,end=s+n;
  if(end+(n&1)>b.length)return false;
  if(t==="ANIM"||t==="ANMF")return false;
  if(t==="VP8X"){
   if(p!==12||n!==10||(b[s]!&2))return false;
   canvas=[1+b.readUIntLE(s+4,3),1+b.readUIntLE(s+7,3)];
   if(!dimensions(...canvas))return false;
  }
  let size:[number,number]|null=null;
  if(t==="VP8 "){
   if(n<10||(b[s]!&1)||!b.subarray(s+3,s+6).equals(Buffer.from([157,1,42])))return false;
   size=[b.readUInt16LE(s+6)&0x3fff,b.readUInt16LE(s+8)&0x3fff];
  }else if(t==="VP8L"){
   if(n<5||b[s]!==47)return false;
   const v=b.readUInt32LE(s+1);if((v>>>29)!==0)return false;
   size=[(v&0x3fff)+1,((v>>>14)&0x3fff)+1];
  }
  if(size){if(image||!dimensions(...size)||(canvas&&(size[0]!==canvas[0]||size[1]!==canvas[1])))return false;image=true;}
  p=end+(n&1);
 }
 return image&&p===b.length;
}
// Container integrity and dimension checks, not a compressed-pixel decoder.
export function detectImageMime(bytes:Buffer):string|null{
 if(png(bytes))return "image/png";
 if(jpeg(bytes))return "image/jpeg";
 if(gif(bytes))return "image/gif";
 if(webp(bytes))return "image/webp";
 return null;
}
export interface ImageReadOptions {
  maxBytes?:number;
  workspace?:string;
  cwd?:string;
  session?:{id:string;generation:number;manager:{assertOpen(ctx:ToolContext,id:string,generation:number,capability?:"observe"|"screenshot"|"semantic_interact"|"navigate"):unknown;assertAuthorizedOpen?(ctx:ToolContext,id:string,generation:number,capability?:"observe"|"screenshot"|"semantic_interact"|"navigate"):Promise<unknown>}};
}
function sameFile(a:{dev:bigint;ino:bigint;size:bigint;mtimeNs:bigint;ctimeNs:bigint;nlink:bigint},b:typeof a):boolean {
 return a.dev===b.dev&&a.ino===b.ino&&a.size===b.size&&a.mtimeNs===b.mtimeNs&&a.ctimeNs===b.ctimeNs&&a.nlink===b.nlink;
}
export async function readImageForMcp(ctx:ToolContext,path:string,options:ImageReadOptions={}):Promise<ToolResult>{
 const admit=async()=>{if(options.session){const s=options.session;
   if(s.manager.assertAuthorizedOpen)await s.manager.assertAuthorizedOpen(ctx,s.id,s.generation,"observe");
   else s.manager.assertOpen(ctx,s.id,s.generation,"observe");}};
 await admit();
 const target=resolveToolTarget(ctx,{path,...(options.workspace?{workspace:options.workspace}:{}),...(options.cwd?{cwd:options.cwd}:{})},{mustExist:false});
 const actual=await realpath(target.absolute);
 if(!target.ownerAccess&&!within(target.root,actual))
  throw new ToolError("Image must remain inside its workspace","path_not_allowed");
 // The shared matcher expects a filename, not an absolute path. Check the
 // requested leaf as well as its canonical target (which can differ for links).
 if ([path, target.absolute, actual].some(p => isSecretFile(basename(p))) ||
     (!target.ownerAccess && [target.display, path, options.cwd ?? ""].some(p => p.split(/[\\/]/).some(isSecretFile)))) {
  throw new ToolError("Protected files cannot be returned as visual evidence", "protected_file");
 }
 const info=await lstat(target.absolute,{bigint:true});
 if(!info.isFile()||info.isSymbolicLink()||info.nlink!==1n)throw new ToolError("Image path must be a regular unlinked file","unsupported_operation");
 const requested=options.maxBytes??DEFAULT_IMAGE_BYTES;
 if(!Number.isSafeInteger(requested)||requested<1)throw new ToolError("Invalid image size limit","invalid_arguments");
 const maxBytes=Math.min(requested,MAX_IMAGE_BYTES);
 if(info.size>BigInt(maxBytes))throw new ToolError("Image exceeds the transport limit","image_too_large");
 const handle=await open(target.absolute,"r");
 let bytes:Buffer;
 try{
  const current=await handle.stat({bigint:true});
  // Check the opened handle before allocating, including growth/replacement races.
  if(current.size>BigInt(maxBytes))throw new ToolError("Image exceeds the transport limit","image_too_large");
  if(!current.isFile()||!sameFile(info,current))throw new ToolError("Image changed before reading","file_changed");
  await admit();
  bytes=Buffer.alloc(Number(current.size));
  let offset=0;
  while(offset<bytes.length){
   const read=await handle.read(bytes,offset,bytes.length-offset,offset);
   if(read.bytesRead===0)break;
   offset+=read.bytesRead;
  }
  const after=await handle.stat({bigint:true});
  const finalPath=await lstat(target.absolute,{bigint:true});
  if(offset!==bytes.length||!sameFile(current,after)||!sameFile(current,finalPath)||!finalPath.isFile()||finalPath.isSymbolicLink()||await realpath(target.absolute)!==actual)throw new ToolError("Image changed while it was read","file_changed");
 }finally{await handle.close();}
 await admit();
 const mime=detectImageMime(bytes);
 if(!mime)throw new ToolError("Unsupported or malformed image; use a bounded PNG, JPEG, GIF or still WebP","unsupported_image_format");
 const sha256=createHash("sha256").update(bytes).digest("hex");
 const text="image "+target.display+" "+mime+" "+bytes.length+" bytes sha256="+sha256;
 return {
  text,
  structured:{path:target.display,...(target.ownerAccess?{absolute_path:target.absolute}:{}),media_type:mime,bytes:bytes.length,sha256,untrusted:true,transport:"mcp_image_block"},
  content:[{type:"image",data:bytes.toString("base64"),mimeType:mime},{type:"text",text}],
 };
}
