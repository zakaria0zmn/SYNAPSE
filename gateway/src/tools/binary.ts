import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { lstat, mkdir, open, realpath, rm, stat, type FileHandle } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import { getKv, setKv } from "../db.ts";
import { withFileMutationLock, writeFileAtomic } from "./atomic-write.ts";
import { assertWritable, ok, resolveToolTarget, ToolError, type ToolContext, type ToolDef } from "./types.ts";

const chunkSize = 48 * 1024;
const maxUploadSize = 32 * 1024 * 1024;
const manifestPrefix = "binary:manifest:";
const idSchema = z.string().uuid();
const scope = { workspace: z.string().optional(), cwd: z.string().optional(), path: z.string().min(1).max(4096) };
const sha = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
type Upload = {
  id: string; owner: string; savedPath: string; path: string; cwd?: string; workspace?: string;
  mode: "create" | "overwrite"; size: number; digest: string; signature: string;
  target_version?: string | null;
  access_profile?: string;
  stage_identity?: string;
  stage_version?: string;
  state: "active" | "publishing" | "committed" | "aborted";
};

function key(id: string) { return manifestPrefix + id; }
function staged(ctx: ToolContext, id: string) { return join(ctx.config.dataDir, "binary-staging", id + ".part"); }
function lookup(ctx: ToolContext, id: string): Upload {
  const raw = getKv(ctx.db, key(id));
  let item:Upload|undefined;
  try {item=raw ? JSON.parse(raw) as Upload : undefined;} catch {throw new ToolError("Invalid upload manifest; preserve recovery evidence","upload_corrupt");}
  if (!item || item.owner !== ctx.principal.sub) throw new ToolError("Unknown upload for this connection", "unknown_upload");
  if (item.id !== id || !idSchema.safeParse(item.id).success || !["active","publishing","committed","aborted"].includes(item.state) || !Number.isSafeInteger(item.size) || item.size < 0 || item.size > maxUploadSize || !/^[a-f0-9]{64}$/.test(item.digest)) throw new ToolError("Invalid upload manifest; preserve recovery evidence","upload_corrupt");
  return item;
}
function outcomeUnknown(): ToolError {
  return new ToolError("Publication may already have changed the destination. Inspect it before starting another upload.", "upload_outcome_unknown");
}
async function destinationIdentity(path: string) {
  try {
    const info = await lstat(path, { bigint: true });
    if (info.isSymbolicLink()) throw new ToolError("Upload destinations must not be symbolic links or junctions", "symlink_not_supported");
    if (!info.isFile()) throw new ToolError("Upload destination is not a regular file", "not_file");
    if ((info.mode & 0o200n) === 0n) throw new ToolError("Upload destination is read-only", "read_only_file");
    if (info.nlink > 1n) throw new ToolError("Upload destination has multiple hard links; refusing to replace it", "hardlink_conflict");
    return { version: fileVersionToken(info), exists: true };
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") return { version: null, exists: false };
    throw error;
  }
}

function authorizedUpload(ctx: ToolContext, item: Upload) {
  // Phase 03 manifests did not record the creating access profile. They are
  // only safe to replay under the owner profile; workspace callers must not
  // inherit an unbound owner-era upload.
  if (!item.access_profile && ctx.config.accessProfile !== "owner") {
    throw new ToolError("Legacy upload lacks access-profile binding; reconciliation is required", "forbidden");
  }
  if (item.access_profile && item.access_profile !== ctx.config.accessProfile) throw new ToolError("Upload is not authorized under current configuration", "forbidden");
  try {
    const target = resolveToolTarget(ctx, {path:item.path,workspace:item.workspace,cwd:item.cwd});
    const norm = (p:string) => process.platform === "win32" ? p.toLowerCase() : p;
    if (norm(target.absolute) !== norm(item.savedPath)) throw new Error("Path changed");
    return target;
  } catch { throw new ToolError("Upload is not authorized under current configuration", "forbidden"); }
}
async function writable(ctx: ToolContext, item: Upload) {
  const target = authorizedUpload(ctx,item);
  assertWritable(ctx, target);
  const current = await destinationIdentity(target.absolute);
  if (item.mode === "create") {
    if (current.exists) throw new ToolError("Destination already exists; no file was replaced", "exists");
  } else if (item.target_version === undefined || current.version !== item.target_version) {
    throw new ToolError("The destination changed after this upload began; inspect it and start a new upload", "destination_changed");
  }
  return target;
}
function active(item: Upload) {
  if (item.state === "publishing") throw outcomeUnknown();
  if (item.state !== "active") throw new ToolError("This upload is no longer open", "upload_closed");
}
function describe(item: Upload) {
  return { upload_id: item.id, path: item.savedPath, expected_bytes: item.size, sha256: item.digest, status: item.state, target_version: item.target_version ?? null };
}

const locks = new WeakMap<Database, Set<string>>();
async function exclusive<T>(ctx: ToolContext, id: string, run: () => Promise<T>): Promise<T> {
  let held = locks.get(ctx.db);
  if (!held) { held = new Set(); locks.set(ctx.db, held); }
  if (held.has(id)) throw new ToolError("An operation on this upload is already in progress", "upload_busy");
  held.add(id);
  try { return await run(); } finally { held.delete(id); }
}

const stageIdentity = (info:{dev:bigint;ino:bigint}) => [info.dev,info.ino].join(":");
async function stageInfo(path:string) {
  try {
    const dir = await lstat(dirname(path));
    if (!dir.isDirectory() || dir.isSymbolicLink()) throw new ToolError("Staging directory is not a regular directory","upload_corrupt");
    const actual=await realpath(dirname(path));
    const expected=join(await realpath(dirname(dirname(path))),"binary-staging");
    if ((process.platform==="win32"?actual.toLowerCase():actual)!==(process.platform==="win32"?expected.toLowerCase():expected)) throw new ToolError("Staging directory was redirected","upload_corrupt");
    const info = await lstat(path,{bigint:true});
    if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1n) throw new ToolError("Staging file is not a regular single-link file","upload_corrupt");
    return info;
  } catch(e) { if ((e as {code?:string}).code === "ENOENT") return null; throw e; }
}
async function getSize(path: string): Promise<number> {
  const info = await stageInfo(path);
  return info ? Number(info.size) : 0;
}
async function openStage(ctx:ToolContext,item:Upload,create:boolean) {
  const path=staged(ctx,item.id);
  if(create) await mkdir(dirname(path),{recursive:true});
  const before=await stageInfo(path);
  if (!before && !create) throw new ToolError("Upload is incomplete","upload_incomplete");
  if (before && item.stage_identity && stageIdentity(before)!==item.stage_identity) throw new ToolError("Staging identity changed","upload_corrupt");
  if (before && item.access_profile && !item.stage_identity) throw new ToolError("Unbound staging file; preserve for reconciliation","upload_corrupt");
  const handle=await open(path,before ? (create ? "a+" : "r") : "ax+");
  try {
    const current=await handle.stat({bigint:true});
    if (!current.isFile() || current.nlink!==1n || (before && stageIdentity(before)!==stageIdentity(current))) throw new ToolError("Staging identity changed","upload_corrupt");
    if (!before) {
      item.stage_identity=stageIdentity(current);
      setKv(ctx.db,key(item.id),JSON.stringify(item));
    }
    return handle;
  } catch(e) { await handle.close(); throw e; }
}
async function removeOwnedStage(ctx:ToolContext,item:Upload) {
  const path=staged(ctx,item.id);
  const info=await stageInfo(path);
  if(!info) return;
  if(!item.stage_identity || stageIdentity(info)!==item.stage_identity || !item.stage_version || fileVersionToken(info)!==item.stage_version) throw new ToolError("Staging ownership or version is unproven; preserve recovery evidence","upload_corrupt");
  await rm(path);
}
async function readAt(handle: FileHandle, length: number, offset: number) {
  const buf = Buffer.alloc(length);
  let read = 0;
  while (read < length) {
    const next = await handle.read(buf, read, length - read, offset + read);
    if (!next.bytesRead) break;
    read += next.bytesRead;
  }
  return buf.subarray(0, read);
}
export function fileVersionToken(stat: { ino: bigint; dev: bigint; size: bigint; mtimeNs: bigint; ctimeNs: bigint }) {
  return sha([stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":"));
}

export const binaryTools: ToolDef[] = [
  {
    name: "fs_read_bytes",
    title: "Read a chunk of binary file data",
    description: "Read up to 48 KiB from a regular file as base64. Continue with the next offset and the same version token. If the file changed, restart from offset zero.",
    scope: "read", readOnly: true,
    schema: {
      ...scope,
      offset: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).default(0),
      length: z.number().int().min(1).max(chunkSize).default(chunkSize),
      version_token: z.string().regex(/^[a-f0-9]{64}$/).optional(),
    },
    async handler(args, ctx) {
      const target = resolveToolTarget(ctx, args, { mustExist: true });
      if (!(await stat(target.absolute)).isFile()) throw new ToolError("Expected a regular file", "not_file");
      const offset = Number(args.offset);
      if (offset > 0 && !args.version_token) throw new ToolError("Provide the earlier version_token on subsequent chunks", "invalid_arguments");
      const handle = await open(target.absolute, "r");
      try {
        const start = await handle.stat({ bigint: true });
        if (!start.isFile()) throw new ToolError("Expected a regular file", "not_file");
        const token = fileVersionToken(start);
        if (args.version_token && args.version_token !== token) throw new ToolError("File changed; restart at offset zero", "file_changed");
        if (start.size > BigInt(Number.MAX_SAFE_INTEGER) || BigInt(offset) > start.size) throw new ToolError("Offset exceeds the file size", "invalid_offset");
        const size = Number(start.size);
        const data = await readAt(handle, Math.min(Number(args.length), size - offset), offset);
        if (token !== fileVersionToken(await handle.stat({ bigint: true }))) throw new ToolError("File changed during read", "file_changed");
        return ok({
          path: target.display, offset, next_offset: offset + data.length, size, version_token: token,
          eof: offset + data.length === size, bytes: data.length, data_base64: data.toString("base64"),
        });
      } finally { await handle.close(); }
    },
  },
  {
    name: "fs_upload_begin",
    title: "Prepare a staged binary upload",
    description: "Reserve a resumable upload with a target path, total byte count and expected SHA-256. Nothing is written to the destination until commit.",
    scope: "write", readOnly: false, destructive: false,
    schema: {
      ...scope, size_bytes: z.number().int().min(0).max(maxUploadSize),
      sha256: z.string().regex(/^[A-Fa-f0-9]{64}$/),
      mode: z.enum(["create", "overwrite"]).default("create"),
      idempotency_key: z.string().min(8).max(200),
    },
    async handler(args, ctx) {
      const target = resolveToolTarget(ctx, args);
      assertWritable(ctx, target);
      const digest = String(args.sha256).toLowerCase();
      const signature = sha(JSON.stringify([target.absolute, args.size_bytes, digest, args.mode]));
      const beginKey = "binary:begin:" + sha(JSON.stringify([ctx.principal.sub, args.idempotency_key]));
      // Replay is a comparison of immutable request arguments, never mutable destination state.
      const replay = (id:string) => {
        const prior = lookup(ctx,id);
        authorizedUpload(ctx,prior);
        const priorSignature = sha(JSON.stringify([prior.savedPath, prior.size, prior.digest, prior.mode]));
        if (priorSignature !== signature) throw new ToolError("Upload key was already used with different arguments","idempotency_conflict");
        return {upload:prior,reused:true};
      };
      const previous = getKv(ctx.db,beginKey);
      if (previous) {
        const {upload} = replay(previous);
        const next_offset = upload.state === "committed" ? upload.size : await getSize(staged(ctx,upload.id));
        return ok({...describe(upload),next_offset,deduplicated:true});
      }
      const initial = await destinationIdentity(target.absolute);
      const begin = ctx.db.transaction(() => {
        const old = getKv(ctx.db, beginKey);
        if (old) {
          return replay(old);
        }
        const openItems = ctx.db.query("SELECT COUNT(*) AS n FROM kv WHERE key LIKE 'binary:manifest:%' AND json_extract(value, '$.state') IN ('active','publishing')").get() as { n: number };
        if (openItems.n >= 8) throw new ToolError("Too many outstanding uploads; finish or abort an existing upload", "upload_limit");
        const upload: Upload = {
          id: crypto.randomUUID(), owner: ctx.principal.sub, savedPath: target.absolute, path: String(args.path),
          cwd: args.cwd as string | undefined, workspace: args.workspace as string | undefined,
          size: Number(args.size_bytes), digest, mode: args.mode as Upload["mode"], signature, state: "active",
          target_version: initial.version, access_profile:ctx.config.accessProfile,
        };
        setKv(ctx.db, key(upload.id), JSON.stringify(upload));
        setKv(ctx.db, beginKey, upload.id);
        return { upload, reused: false };
      });
      const { upload, reused } = begin.immediate();
      const next_offset = upload.state === "committed" ? upload.size : await getSize(staged(ctx, upload.id));
      return ok({ ...describe(upload), next_offset, deduplicated: reused });
    },
  },
  {
    name: "fs_upload_chunk",
    title: "Append or safely retry one binary upload chunk",
    description: "Send up to 48 KiB of canonical base64 at the reported offset. Retrying matching bytes never appends them twice. Gaps and mismatched overlapping bytes are rejected.",
    scope: "write", readOnly: false, destructive: false,
    schema: {
      upload_id: idSchema, offset: z.number().int().min(0).max(maxUploadSize),
      data_base64: z.string().min(4).max(Math.ceil(chunkSize / 3) * 4),
    },
    async handler(args, ctx) {
      const id = String(args.upload_id);
      const encoded = String(args.data_base64);
      const data = Buffer.from(encoded, "base64");
      if (!data.length || data.length > chunkSize || data.toString("base64") !== encoded) {
        throw new ToolError("Chunk must be canonical non-empty base64", "invalid_base64");
      }
      return exclusive(ctx, id, async () => {
        const item = lookup(ctx, id);
        active(item);
        await writable(ctx, item);
        const offset = Number(args.offset);
        if (offset + data.length > item.size) throw new ToolError("Chunk extends beyond declared upload size", "invalid_offset");
        const handle = await openStage(ctx,item,true);
        try {
          const saved = (await handle.stat()).size;
          if (saved > item.size) throw new ToolError("Staged data exceeds the declared size", "upload_corrupt");
          if (offset > saved) throw new ToolError("Chunk offset is ahead of uploaded bytes; query begin with the same key", "invalid_offset");
          const overlap = Math.min(saved - offset, data.length);
          if (overlap && !(await readAt(handle, overlap, offset)).equals(data.subarray(0, overlap))) {
            throw new ToolError("Chunk does not match the previously staged bytes", "chunk_conflict");
          }
          let at = overlap;
          while (at < data.length) {
            const w = await handle.write(data, at, data.length - at, null);
            if (!w.bytesWritten) throw new ToolError("No bytes were appended; retry at the actual offset", "upload_short_write");
            at += w.bytesWritten;
          }
          if (data.length > overlap) await handle.sync();
          return ok({ upload_id: id, next_offset: Math.max(saved, offset + data.length), deduplicated: overlap === data.length });
        } finally { await handle.close(); }
      });
    },
  },
  {
    name: "fs_upload_status",
    title: "Inspect staged upload state",
    description: "Read-only status for uploads owned by this connection, including staged progress, destination identity state and uncertain publication state.",
    scope: "read", readOnly: true,
    schema: { upload_id: idSchema.optional(), limit: z.number().int().min(1).max(50).default(20) },
    async handler(args, ctx) {
      const id = typeof args.upload_id === "string" ? args.upload_id : null;
      const selected: Upload[] = [];
      if (id) {
        const item = lookup(ctx,id);
        authorizedUpload(ctx,item);
        selected.push(item);
      } else {
        // Owner-filter before the limit; direct ID lookup must never depend on list pagination.
        const rows = ctx.db.query("SELECT key FROM kv WHERE key LIKE 'binary:manifest:%' AND json_valid(value) AND json_extract(value,'$.owner') = ? ORDER BY key DESC").iterate(ctx.principal.sub) as Iterable<{key:string}>;
        for (const row of rows) {
          try {
            const item = lookup(ctx,row.key.slice(manifestPrefix.length));
            authorizedUpload(ctx,item);
            selected.push(item);
          } catch (error) {
            if (!(error instanceof ToolError) || error.code !== "forbidden") throw error;
          }
          if (selected.length >= Number(args.limit)) break;
        }
      }
      const items = [];
      for (const item of selected) {
        const stagedBytes = await getSize(staged(ctx, item.id));
        let targetState = "unknown";
        let targetVersion: string | null = null;
        try {
          const target = authorizedUpload(ctx,item);
          {
            const current = await destinationIdentity(target.absolute);
            targetVersion = current.version;
            if (item.mode === "create" && current.exists) targetState = "exists";
            else if (current.version === (item.target_version ?? null)) targetState = current.exists ? "unchanged" : "absent";
            else targetState = "changed";
          }
        } catch (error) {
          targetState = error instanceof ToolError ? error.code : "unknown";
        }
        authorizedUpload(ctx,item);
        items.push({
          ...describe(item),
          staged_bytes: stagedBytes,
          next_offset: item.state === "committed" ? item.size : item.state === "active" ? stagedBytes : null,
          remaining_bytes: item.state === "active" ? Math.max(0, item.size - stagedBytes) : item.state === "committed" ? 0 : null,
          target_state: targetState,
          target_version: targetVersion,
          committed: item.state === "committed",
        });
      }
      const text = [`uploads: ${items.length}`, ...items.map((item) =>
        `${item.upload_id} | ${item.status} | ${item.staged_bytes}/${item.expected_bytes} B | target=${item.target_state} | ${item.path}`,
      )].join("\n");
      return ok({ items, total: items.length }, text);
    },
  },
  {
    name: "fs_upload_commit",
    title: "Verify and publish a complete binary upload",
    description: "Verify the declared byte count and SHA-256 before publishing the staged file. Create mode refuses to replace existing files. Repeating a confirmed commit returns the same receipt.",
    scope: "write", readOnly: false, destructive: true,
    schema: { upload_id: idSchema },
    async handler(args, ctx) {
      const id = String(args.upload_id);
      return exclusive(ctx, id, async () => {
        const item = lookup(ctx, id);
        assertWritable(ctx,authorizedUpload(ctx,item));
        if (item.state === "committed") return ok({ ...describe(item), deduplicated: true });
        active(item);
        const target = await writable(ctx, item);
        const part = staged(ctx, id);
        if (await getSize(part) !== item.size) throw new ToolError("Upload is incomplete", "upload_incomplete");
        const handle = await openStage(ctx,item,item.size===0);
        let content:Buffer;
        try {
          const before=await handle.stat({bigint:true});
          if (before.size!==BigInt(item.size)) throw new ToolError("Upload is incomplete","upload_incomplete");
          content=await readAt(handle,item.size,0);
          const after=await handle.stat({bigint:true});
          const current=await stageInfo(part);
          if(!current || fileVersionToken(before)!==fileVersionToken(after) || fileVersionToken(before)!==fileVersionToken(current)) throw new ToolError("Staged data changed during verification","upload_corrupt");
          item.stage_version=fileVersionToken(after);
        } finally {await handle.close();}
        await mkdir(dirname(target.absolute), { recursive: true });
        if (content.length !== item.size || sha(content) !== item.digest) {
          throw new ToolError("Staged bytes do not match the declared SHA-256", "checksum_mismatch");
        }
        await withFileMutationLock(target.absolute, async () => {
          await writable(ctx, item);
          item.state = "publishing";
          setKv(ctx.db, key(id), JSON.stringify(item));
          try {
            await writeFileAtomic(target.absolute, content, { createOnly: item.mode === "create" });
          } catch (error) {
            if (error instanceof ToolError && error.code === "write_outcome_unknown") throw error;
            item.state = "active";
            setKv(ctx.db, key(id), JSON.stringify(item));
            throw error;
          }
          item.state = "committed";
          try { setKv(ctx.db, key(id), JSON.stringify(item)); } catch { throw outcomeUnknown(); }
        });
        let cleanup_pending=false;
        try { await removeOwnedStage(ctx,item); } catch { cleanup_pending=true; }
        return ok({ ...describe(item), deduplicated: false, cleanup_pending });
      });
    },
  },
  {
    name: "fs_upload_abort",
    title: "Discard an unpublished binary upload",
    description: "Discard only this upload's staged data. Existing destination files are left untouched.",
    scope: "write", readOnly: false, destructive: false,
    schema: { upload_id: idSchema },
    async handler(args, ctx) {
      const id = String(args.upload_id);
      return exclusive(ctx, id, async () => {
        const item = lookup(ctx, id);
        assertWritable(ctx,authorizedUpload(ctx,item));
        if (item.state === "aborted") return ok(describe(item));
        active(item);
        const info=await stageInfo(staged(ctx,id));
        if (info && item.stage_identity && stageIdentity(info)===item.stage_identity) item.stage_version=fileVersionToken(info);
        item.state = "aborted";
        setKv(ctx.db, key(id), JSON.stringify(item));
        let cleanup_pending=false;
        try {await removeOwnedStage(ctx,item);} catch {cleanup_pending=true;}
        return ok({...describe(item),cleanup_pending});
      });
    },
  },
];
