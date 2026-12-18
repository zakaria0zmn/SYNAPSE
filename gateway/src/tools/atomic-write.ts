import { dlopen, FFIType, ptr } from "bun:ffi";
import { link, lstat, mkdir, open, readdir, readFile, realpath, rename, stat, unlink } from "node:fs/promises";
import type { Stats } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { ToolError } from "./types.ts";

const LOCK_WAIT_MS = 10_000;
const TEMP_STALE_MS = 60_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
interface TempOwner { v: 2; pid: number; token: string; target: string; created_at: number }
const errno = (e: unknown) => (e as NodeJS.ErrnoException | undefined)?.code;
const keyPath = (p: string) => process.platform === "win32" ? resolve(p).toLowerCase() : resolve(p);
function definitelyDead(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fffffff) return false;
  try { process.kill(pid, 0); return false; }
  catch (error) { return errno(error) === "ESRCH"; }
}
async function canonicalTarget(path: string): Promise<string> {
  try { return keyPath(await realpath(path)); }
  catch (error) {
    if (errno(error) !== "ENOENT") throw error;
    try { return keyPath(join(await realpath(dirname(path)), basename(path))); }
    catch (parentError) {
      if (errno(parentError) !== "ENOENT") throw parentError;
      return keyPath(path);
    }
  }
}
function wide(s: string) { return Buffer.from(s + "\0", "utf16le"); }
let kernel32: ReturnType<typeof dlopen> | null = null;
function win32() {
  if (!kernel32) kernel32 = dlopen("kernel32.dll", {
    MoveFileExW: { args: [FFIType.ptr, FFIType.ptr, FFIType.u32], returns: FFIType.i32 },
    ReplaceFileW: { args: [FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
    CreateFileW: { args: [FFIType.ptr, FFIType.u32, FFIType.u32, FFIType.ptr, FFIType.u32, FFIType.u32, FFIType.ptr], returns: FFIType.u64 },
    CloseHandle: { args: [FFIType.u64], returns: FFIType.i32 },
    LocalFree: { args: [FFIType.ptr], returns: FFIType.ptr },
    GetLastError: { args: [], returns: FFIType.u32 },
  });
  return kernel32.symbols as unknown as {
    MoveFileExW: (a: unknown,b: unknown,c: number) => number;
    ReplaceFileW: (a: unknown,b: unknown,c: unknown,d: number,e: unknown,f: unknown) => number;
    CreateFileW: (a: unknown,b: number,c: number,d: unknown,e: number,f: number,g: unknown) => number | bigint;
    CloseHandle: (h: bigint) => number;
    LocalFree: (p: bigint) => bigint;
    GetLastError: () => number;
  };
}

let security: ReturnType<typeof dlopen> | null = null;
function securityApi() {
  if (!security) security = dlopen("advapi32.dll", {
    GetNamedSecurityInfoW: { args: [FFIType.ptr, FFIType.u32, FFIType.u32, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr], returns: FFIType.u32 },
    SetNamedSecurityInfoW: { args: [FFIType.ptr, FFIType.u32, FFIType.u32, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr], returns: FFIType.u32 },
  });
  return security.symbols as unknown as {
    GetNamedSecurityInfoW: (name: unknown, type: number, info: number, owner: unknown, group: unknown, dacl: unknown, sacl: unknown, sd: unknown) => number;
    SetNamedSecurityInfoW: (name: unknown, type: number, info: number, owner: unknown, group: unknown, dacl: unknown, sacl: unknown) => number;
  };
}
function copyDacl(source: string, destination: string): void {
  if (process.platform !== "win32") return;
  const api = securityApi();
  const descriptor = new BigUint64Array(1), dacl = new BigUint64Array(1);
  const rc = api.GetNamedSecurityInfoW(ptr(wide(source)), 1, 0x4, null, null, ptr(dacl), null, ptr(descriptor));
  if (rc !== 0 || descriptor[0] === 0n) throw new ToolError("Could not read the target security descriptor (Windows error " + rc + ").", "metadata_preservation_failed");
  try {
    const set = api.SetNamedSecurityInfoW(ptr(wide(destination)), 1, 0x4 | 0x80000000, null, null, dacl[0]!, null);
    if (set !== 0) throw new ToolError("Could not apply the target DACL to the replacement (Windows error " + set + ").", "metadata_preservation_failed");
  } finally {
    win32().LocalFree(descriptor[0]!);
  }
}

/** Windows owns the exclusive handle and removes OUR newly created lock on close,
 * including process death. Never unlink or rename someone else's lock by pathname.
 * A legacy/colliding lock fails closed; no automatic stale-name deletion.
 */
export async function withFileMutationLock<T>(path: string, task: () => Promise<T>): Promise<T> {
  // Resolve again after creating missing parents, including existing junction aliases.
  await mkdir(dirname(path), { recursive: true });
  const target = await canonicalTarget(path);
  const lockPath = join(dirname(target), "." + basename(target) + ".lb-write.lock");
  const started = performance.now();
  if (process.platform === "win32") {
    const api = win32();
    const name = wide(lockPath);
    for (;;) {
      // GENERIC_WRITE|DELETE, no sharing, CREATE_NEW, DELETE_ON_CLOSE|NORMAL.
      const raw = api.CreateFileW(ptr(name), 0x40010000, 0, null, 1, 0x04000080, null);
      const handle = BigInt(raw);
      if (BigInt.asUintN(64, handle) !== 0xffffffffffffffffn) {
        try { return await task(); }
        finally {
          if (!api.CloseHandle(handle)) throw new ToolError("Could not release mutation handle; reconcile the operation.", "write_outcome_unknown");
        }
      }
      const error = api.GetLastError();
      if (![5, 32, 33, 80, 183, 303].includes(error)) throw new ToolError("Could not acquire mutation lock (Windows error " + error + ").", "resource_busy");
      if (performance.now() - started >= LOCK_WAIT_MS) throw new ToolError("Mutation lock is busy; legacy lock files require explicit inspection.", "resource_busy");
      await Bun.sleep(25);
    }
  }
  // Non-Windows fallback: no stale-lock stealing. Crash leftovers require review.
  for (;;) {
    let handle: Awaited<ReturnType<typeof open>>;
    try { handle = await open(lockPath, "wx"); }
    catch (error) {
      if (errno(error) !== "EEXIST") throw error;
      if (performance.now() - started >= LOCK_WAIT_MS) throw new ToolError("Mutation lock is busy.", "resource_busy");
      await Bun.sleep(25); continue;
    }
    try { return await task(); }
    finally { await handle.close(); await unlink(lockPath); }
  }
}

type ReplaceResult = { ok: boolean; error: number };
type ReplaceOperation = (temp: string, target: string, backup: string) => ReplaceResult | Promise<ReplaceResult>;
function replaceFileW(temp: string, target: string, backup: string): ReplaceResult {
  const api = win32();
  const replaced = wide(target), replacement = wide(temp), saved = wide(backup);
  const result = api.ReplaceFileW(ptr(replaced), ptr(replacement), ptr(saved), 0, null, null);
  return result !== 0 ? { ok: true, error: 0 } : { ok: false, error: api.GetLastError() };
}
async function absent(path: string): Promise<boolean> {
  try { await lstat(path); return false; }
  catch (error) { if (errno(error) === "ENOENT") return true; throw error; }
}
async function removeOwned(path: string): Promise<boolean> {
  try { await unlink(path); return true; }
  catch (error) { return errno(error) === "ENOENT"; }
}
async function createMarker(path: string, value: string): Promise<void> {
  const handle = await open(path, "wx");
  try { await handle.writeFile(value, "utf8"); await handle.sync(); }
  finally { await handle.close(); }
}
function unknownPublication(path: string, temp: string, backup: string, cause: unknown): ToolError {
  return new ToolError("Atomic publication outcome unknown; do not retry or remove recovery files. Target: " + path +
    "; replacement: " + temp + "; original backup: " + backup + "; cause: " + String(cause), "write_outcome_unknown");
}
function matchingTemp(name: string, base: string): string | null {
  const prefix = "." + base + ".lb-";
  const compare = process.platform === "win32" ? name.toLowerCase() : name;
  const start = process.platform === "win32" ? prefix.toLowerCase() : prefix;
  if (!compare.startsWith(start) || !compare.endsWith(".tmp")) return null;
  const id = name.slice(prefix.length, -4);
  return UUID.test(id) ? id : null;
}

/** Publication is deliberately conservative. ReplaceFileW can partially move
 * files on failure (1176/1177); always provide a same-directory backup name.
 * A synced publication marker prevents automatic deletion of recovery evidence.
 * Only pre-publication temp files may be swept. No overwrite fallback on ENOENT.
 */
export async function assertNoUnresolvedPublication(path: string): Promise<void> {
  const dir = dirname(path), base = basename(path);
  let names: string[];
  try { names = await readdir(dir); }
  catch (error) { if (errno(error) === "ENOENT") return; throw error; }
  for (const name of names) {
    if (name.toLowerCase().endsWith(".publish") && matchingTemp(name.slice(0, -8), base))
      throw new ToolError("Unresolved publication evidence for this target; inspect recovery files first.", "write_recovery_required");
  }
}

interface PublicationMarker extends TempOwner { backup: string; phase: "publishing" }
export interface PublicationRecovery {
  target: string;
  token: string;
  temp: string;
  backup: string;
  owner_path: string;
  marker_path: string;
  restore_path: string;
  target_exists: boolean;
  replacement_exists: boolean;
  backup_exists: boolean;
  restore_exists: boolean;
  valid: boolean;
  problems: string[];
}

async function readMarker(path: string): Promise<PublicationMarker | null> {
  try {
    const info = await lstat(path);
    if (!info.isFile() || info.nlink !== 1 || info.size > 16384) return null;
    const value = JSON.parse(await readFile(path, "utf8")) as PublicationMarker;
    if (value?.v !== 2 || value.phase !== "publishing" || !UUID.test(value.token) ||
        !Number.isSafeInteger(value.pid) || value.pid <= 0 || typeof value.target !== "string" ||
        typeof value.backup !== "string" || !Number.isFinite(value.created_at)) return null;
    return value;
  } catch { return null; }
}

async function recoveryStat(path: string): Promise<Stats | null> {
  try { return await lstat(path); }
  catch (error) { if (errno(error) === "ENOENT") return null; throw error; }
}

// Recovery mutations must obey the same file identity restrictions as writes.
// Inspect the leaf itself; never follow a substituted symlink or special entry.
function requireRecoveryFile(info: Stats, path: string, writable = true): void {
  if (!info.isFile() || info.isSymbolicLink())
    throw new ToolError("Unsupported recovery entry: " + path, "invalid_recovery_evidence");
  if (info.nlink !== 1)
    throw new ToolError("Recovery would modify a multiply-linked file: " + path, "hardlink_conflict");
  if (writable && process.platform === "win32" && (info.mode & 0o200) === 0)
    throw new ToolError("Recovery refuses a read-only file: " + path, "read_only_file");
}

/** Read-only inventory: even malformed markers remain visible. Never imply
 * that a target blocked by a marker has no evidence to reconcile. */
export async function inspectPublicationRecovery(path: string): Promise<PublicationRecovery[]> {
  const dir = dirname(path), base = basename(path), canonical = await canonicalTarget(path);
  let names: string[];
  try { names = await readdir(dir); } catch (error) { if (errno(error) === "ENOENT") return []; throw error; }
  const found: PublicationRecovery[] = [];
  for (const name of names.sort()) {
    if (!name.toLowerCase().endsWith(".publish")) continue;
    const tempName = name.slice(0, -8), token = matchingTemp(tempName, base);
    if (!token) continue;
    const markerPath = join(dir, name), temp = join(dir, tempName), backup = temp + ".backup";
    const ownerPath = temp + ".owner", restore = temp + ".restore";
    const problems: string[] = [];
    const marker = await readMarker(markerPath);
    if (!marker) problems.push("Malformed, unreadable, or unsupported publication marker.");
    else if (marker.token !== token || keyPath(marker.target) !== canonical ||
             keyPath(marker.backup) !== keyPath(backup))
      problems.push("Marker token, target, or backup does not match its derived paths.");
    const ownerInfo = await recoveryStat(ownerPath);
    if (ownerInfo) {
      const owner = await readOwner(ownerPath);
      if (!owner || !marker || owner.token !== token || keyPath(owner.target) !== canonical ||
          owner.pid !== marker.pid || owner.created_at !== marker.created_at)
        problems.push("Owner record does not match the publication marker.");
    }
    const restoreExists = !(await absent(restore));
    if (restoreExists) problems.push("Prior rollback safety file exists; manual reconciliation required.");
    found.push({
      target: path, token, temp, backup, owner_path: ownerPath, marker_path: markerPath,
      restore_path: restore, target_exists: !(await absent(path)),
      replacement_exists: !(await absent(temp)), backup_exists: !(await absent(backup)),
      restore_exists: restoreExists, valid: problems.length === 0, problems,
    });
  }
  return found;
}

/** A same-directory move that must NOT replace an existing destination.
 * Windows MoveFileExW with flags 0 refuses destination collisions and cannot
 * silently fall back to a cross-volume copy. The non-Windows link/unlink
 * fallback may leave two links on interruption, which recovery refuses.
 */
async function moveRecoveryExclusive(from: string, to: string): Promise<void> {
  if (process.platform === "win32") {
    const api = win32();
    if (!api.MoveFileExW(ptr(wide(from)), ptr(wide(to)), 0))
      throw new ToolError("Recovery move failed (Windows error " + api.GetLastError() + "); preserve all evidence.", "recovery_failed");
  } else {
    await link(from, to);
    await unlink(from);
  }
}

/** Explicit operator recovery, under the same mutation lock.
 * Validate every artifact before changing anything. Recovery is not an atomic
 * multi-file transaction. On a failed move/cleanup, the marker and any surviving
 * evidence remain; never return success or clear a pending idempotency claim.
 */
export async function resolvePublicationRecovery(
  path: string,
  action: "accept" | "rollback",
): Promise<{ action: "accept" | "rollback"; target: string; removed: string[] }> {
  if (action !== "accept" && action !== "rollback")
    throw new ToolError("Unsupported recovery action.", "invalid_arguments");
  return await withFileMutationLock(path, async () => {
    const evidence = await inspectPublicationRecovery(path);
    if (evidence.length === 0) throw new ToolError("No unresolved publication evidence for this target.", "no_recovery_evidence");
    if (evidence.length > 1) throw new ToolError("Multiple publication records exist; manual inspection is required.", "ambiguous_recovery_evidence");
    const record = evidence[0]!;
    if (!record.valid) throw new ToolError("Invalid recovery evidence at " + record.marker_path + ": " +
      record.problems.join(" "), "invalid_recovery_evidence");

    const targetInfo = await recoveryStat(record.target);
    if (targetInfo) requireRecoveryFile(targetInfo, record.target, action === "rollback");
    if (action === "accept" && !targetInfo)
      throw new ToolError("Current target is missing; accept would lose data. Use rollback.", "recovery_target_missing");

    for (const file of [record.temp, record.backup, record.owner_path, record.marker_path]) {
      const info = await recoveryStat(file);
      if (info) requireRecoveryFile(info, file);
      else if (file === record.marker_path)
        throw new ToolError("Publication marker disappeared during validation.", "invalid_recovery_evidence");
    }

    const removed: string[] = [];
    async function removeChecked(file: string): Promise<void> {
      const info = await recoveryStat(file);
      if (!info) return;
      requireRecoveryFile(info, file);
      if (!(await removeOwned(file)) || !(await absent(file)))
        throw new ToolError("Recovery cleanup incomplete at " + file + "; marker retained. Re-inspect before continuing.", "recovery_incomplete");
      removed.push(file);
    }

    if (action === "rollback") {
      if (!(await recoveryStat(record.backup)))
        throw new ToolError("Original backup is missing; manual inspection or external backup required.", "recovery_backup_missing");
      // Move the currently published target aside rather than replacing it with
      // ReplaceFileW (which can merge the *current* target's metadata into the
      // original backup). Both moves refuse destination collisions.
      // Any interrupted rollback leaves the .restore artifact and marker.
      try {
        if (targetInfo) await moveRecoveryExclusive(record.target, record.restore_path);
        await moveRecoveryExclusive(record.backup, record.target);
      } catch (error) {
        throw new ToolError("Rollback outcome requires reconciliation; original backup/target/restore evidence preserved: " +
          String(error), "recovery_failed");
      }
      const restored = await recoveryStat(record.target);
      if (!restored || !restored.isFile() || restored.nlink !== 1)
        throw new ToolError("Restored target could not be verified; marker retained.", "recovery_incomplete");
      // The displaced target is discarded only after the backup move succeeds.
      await removeChecked(record.restore_path);
    }

    // Never remove the publication marker until all cleanup is confirmed.
    for (const file of [record.temp, record.backup, record.owner_path]) await removeChecked(file);
    if (await recoveryStat(record.restore_path))
      throw new ToolError("Rollback safety evidence remains; marker retained.", "recovery_incomplete");
    if (!(await recoveryStat(record.target)))
      throw new ToolError("Target disappeared during recovery; marker retained.", "recovery_incomplete");
    await removeChecked(record.marker_path);
    return { action, target: path, removed };
  });
}

export async function writeFileAtomic(path: string, content: string | Uint8Array, options: { replace?: ReplaceOperation; beforePublish?: () => Promise<void>; createOnly?: boolean } = {}): Promise<void> {
  let existing: Awaited<ReturnType<typeof stat>> | null = null;
  try { existing = await stat(path); }
  catch (error) { if (errno(error) !== "ENOENT") throw error; }
  if (options.createOnly && existing) throw new ToolError("Target already exists; no file was replaced.", "exists");
  if (existing) {
    if (existing.nlink > 1) throw new ToolError("Atomic replacement would break existing hardlinks.", "hardlink_conflict");
    if (process.platform === "win32" && (existing.mode & 0o200) === 0) throw new ToolError("The file is read-only.", "read_only_file");
  }
  const dir = dirname(path), base = basename(path);
  await cleanupAbandonedTemps(dir, base);
  await assertNoUnresolvedPublication(path);
  const id = randomUUID(), temp = join(dir, "." + base + ".lb-" + id + ".tmp");
  const ownerPath = temp + ".owner", marker = temp + ".publish", backup = temp + ".backup";
  const owner: TempOwner = { v: 2, pid: process.pid, token: id, target: await canonicalTarget(path), created_at: Date.now() };
  let ownsOwner = false, ownsTemp = false, publishing = false, published = false;
  let handle: Awaited<ReturnType<typeof open>> | null = null;
  try {
    // Record ownership before creating the temp. Exclusive opens prevent collisions.
    handle = await open(ownerPath, "wx"); ownsOwner = true;
    await handle.writeFile(JSON.stringify(owner), "utf8"); await handle.sync(); await handle.close(); handle = null;
    handle = await open(temp, "wx"); ownsTemp = true;
    await handle.close(); handle = null;
    // A replacement must never be less confidential than the file it replaces.
    if (existing) copyDacl(path, temp);
    handle = await open(temp, "r+");
    if (typeof content === "string") await handle.writeFile(content, "utf8");
    else await handle.writeFile(content);
    await handle.sync(); await handle.close(); handle = null;
    await options.beforePublish?.();
    if (!(await absent(backup))) throw new ToolError("Unexpected recovery backup collision.", "resource_busy");
    // From this point onward even an exception must keep evidence and the pending receipt.
    publishing = true;
    await createMarker(marker, JSON.stringify({ ...owner, backup, phase: "publishing" }));
    if (!existing) {
      // Exclusive publication: an external creator cannot be silently overwritten.
      try { await link(temp, path); }
      catch (error) {
        if (errno(error) === "EEXIST") {
          // Publication did not take place. Remove only our known artifacts.
          const clean = await removeOwned(temp);
          if (clean && await removeOwned(ownerPath) && await removeOwned(marker)) {
            publishing = false; ownsTemp = false; ownsOwner = false;
            throw new ToolError("Target appeared during publication; re-read it.", "version_mismatch");
          }
        }
        throw error;
      }
    } else if (process.platform === "win32" || options.replace) {
      const result = await (options.replace ?? replaceFileW)(temp, path, backup);
      if (!result.ok) throw new Error("ReplaceFileW error " + result.error);
    } else {
      await rename(temp, path);
    }
    published = true;
  } catch (error) {
    if (handle) await handle.close().catch(() => {});
    if (publishing) throw unknownPublication(path, temp, backup, error);
    if (ownsTemp) await removeOwned(temp);
    if (ownsOwner) await removeOwned(ownerPath);
    throw error;
  } finally {
    if (published) {
      // If cleanup fails, leave the marker and owner for explicit reconciliation.
      if (await removeOwned(temp) && await removeOwned(backup) && await removeOwned(ownerPath))
        await removeOwned(marker);
    }
  }
}

async function readOwner(path: string): Promise<TempOwner | null> {
  try {
    const info = await lstat(path);
    if (!info.isFile() || info.nlink !== 1 || info.size > 8192) return null;
    const owner = JSON.parse(await readFile(path, "utf8")) as TempOwner;
    if (owner?.v !== 2 || !UUID.test(owner.token) || !Number.isSafeInteger(owner.pid) ||
        owner.pid <= 0 || typeof owner.target !== "string" || !Number.isFinite(owner.created_at)) return null;
    return owner;
  } catch { return null; }
}

/** Called under the target mutation lock in normal operation. A marker, legacy
 * record, invalid token/path, live/unknown PID, link, or unknown filesystem
 * state is preserved. This is not protection from arbitrary external writers.
 */
export async function cleanupAbandonedTemps(dir: string, targetBase: string,
  opts: { now?: number; staleMs?: number } = {}): Promise<{ removed: number; skipped: number }> {
  const now = opts.now ?? Date.now(), staleMs = opts.staleMs ?? TEMP_STALE_MS;
  let names: string[];
  try { names = await readdir(dir); } catch { return { removed: 0, skipped: 0 }; }
  const target = await canonicalTarget(join(dir, targetBase));
  let removed = 0, skipped = 0;
  for (const name of names) {
    if (!name.endsWith(".owner")) continue;
    const tempName = name.slice(0, -6), token = matchingTemp(tempName, targetBase);
    if (!token) continue;
    const temp = join(dir, tempName), ownerPath = join(dir, name);
    try {
      const owner = await readOwner(ownerPath);
      if (!owner || owner.token !== token || keyPath(owner.target) !== target ||
          !definitelyDead(owner.pid) || now - owner.created_at < staleMs ||
          !(await absent(temp + ".publish")) || !(await absent(temp + ".backup"))) { skipped++; continue; }
      if (!(await absent(temp))) {
        const info = await lstat(temp);
        if (!info.isFile() || info.nlink !== 1 || !(await removeOwned(temp))) { skipped++; continue; }
      }
      if (await removeOwned(ownerPath)) removed++; else skipped++;
    } catch { skipped++; }
  }
  return { removed, skipped };
}
