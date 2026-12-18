// Terminal revocation receipts only. Not wired to gateway startup or auth.
import { Database } from "bun:sqlite";
import { createHash, randomBytes } from "node:crypto";
import { closeSync, lstatSync, openSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { openPinnedWindowsRevocationFile } from "./windows-revocation-lease.ts";

const NAME = "device-revocations.sqlite";
const VERSION = 1;
const ID = /^[a-f0-9]{32}$/;
// Exported to seed the disposable Windows install fixture. No provisioning call.
export const REVOCATION_STORE_SCHEMA = Object.freeze([
  `CREATE TABLE retired_enrollments (
    enrollment_id TEXT PRIMARY KEY NOT NULL,
    retired_revision INTEGER NOT NULL CHECK (retired_revision > 0)
  ) STRICT`,
  `CREATE TABLE store_identity (
    store_id TEXT PRIMARY KEY NOT NULL,
    version INTEGER NOT NULL CHECK (version = 1)
  ) STRICT`,
]);

// Windows opens existing ACL-pinned stores. Its installer is not supplied here.
export function classifyRevocationStorePlatform(platform: string, hasOwnerUid: boolean, arch?: string) {
  if (platform === "win32") return arch === "x64" ? "windows_ntfs_x64" : "unsupported_platform";
  return hasOwnerUid ? "posix_owner_uid" : "unsupported_platform";
}

export function revocationStorePlatform() {
  return classifyRevocationStorePlatform(process.platform, typeof process.getuid === "function", process.arch);
}

export class UnsupportedRevocationStorePlatform extends Error {
  readonly code = "unsupported_platform";
  constructor() { super("Revocation store provisioning requires a POSIX owner UID"); }
}

export type RevocationAnchor = Readonly<{
  storeId: string; directoryIdentity: string; fileIdentity: string;
}>;

type Location = Readonly<{ authorityDir: string; gatewayDataDir: string }>;
type Retired = { state: "retired"; enrollmentId: string; retiredRevision: number };
type Unavailable = { state: "unavailable" };
type Receipt = Retired | { state: "unknown" } | Unavailable;

const unavailable = (): Unavailable => ({ state: "unavailable" });
const isId = (value: string) => typeof value === "string" && ID.test(value);

function ownerIdentity(path: string, directory: boolean): string {
  const info = lstatSync(path, { bigint: true });
  const uid = process.getuid?.();
  if (uid == null || info.uid !== BigInt(uid) || (info.mode & 0o077n) !== 0n ||
      (directory ? !info.isDirectory() : !info.isFile() || info.nlink !== 1n)) {
    throw Error("Revocation store requires a private POSIX directory and single-link owner file");
  }
  return `${info.dev}:${info.ino}`;
}

function holds(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep));
}

function resolveLocation(location: Location) {
  const requestedAuthority = resolve(location.authorityDir);
  const authorityDir = realpathSync(requestedAuthority);
  if (authorityDir !== requestedAuthority) throw Error("Revocation directory must not be a link");
  const gatewayDir = realpathSync(location.gatewayDataDir);
  if (holds(authorityDir, gatewayDir) || holds(gatewayDir, authorityDir)) {
    throw Error("Revocation data must be outside the gateway restore directory");
  }
  return { authorityDir, dbPath: join(authorityDir, NAME) };
}

function pin(db: Database, expected: RevocationAnchor): void {
  const schema = db.query("SELECT sql FROM sqlite_schema WHERE sql IS NOT NULL ORDER BY name").all() as
    Array<{ sql: string }>;
  if (schema.length !== REVOCATION_STORE_SCHEMA.length || schema.some((row, i) => row.sql !== REVOCATION_STORE_SCHEMA[i])) {
    throw Error("Unexpected revocation store schema");
  }
  const rows = db.query("SELECT store_id, version FROM store_identity LIMIT 2").all() as
    Array<{ store_id: string; version: number }>;
  if (rows.length !== 1 || rows[0]?.store_id !== expected.storeId || rows[0].version !== VERSION) {
    throw Error("Revocation store identity mismatch");
  }
}

function setDurability(db: Database): void {
  db.exec("PRAGMA synchronous=FULL; PRAGMA busy_timeout=2000;");
  const mode = db.query("PRAGMA journal_mode").get() as { journal_mode?: string };
  const sync = db.query("PRAGMA synchronous").get() as { synchronous?: number };
  if (mode.journal_mode !== "delete" || sync.synchronous !== 2) {
    throw Error("Revocation store durability profile not available");
  }
}

/** Explicit new store creation only. No default paths, adoption, or auto-provision on open. */
export function provisionRevocationStore(location: Location): RevocationAnchor {
  if (revocationStorePlatform() !== "posix_owner_uid") throw new UnsupportedRevocationStorePlatform();
  const { authorityDir, dbPath } = resolveLocation(location);
  const directoryIdentity = ownerIdentity(authorityDir, true);
  // O_EXCL ensures an existing file is never opened for provisioning.
  closeSync(openSync(dbPath, "wx", 0o600));
  const fileIdentity = ownerIdentity(dbPath, false);
  const storeId = randomBytes(16).toString("hex"); // Public identity marker, not a credential.
  const db = new Database(dbPath, { readwrite: true, create: false, strict: true });
  try {
    setDurability(db);
    db.transaction(() => {
      db.exec(REVOCATION_STORE_SCHEMA.join(";\n"));
      db.query("INSERT INTO store_identity VALUES (?, ?)").run(storeId, VERSION);
    }).immediate();
  } finally { db.close(); }
  return Object.freeze({ storeId, directoryIdentity, fileIdentity });
}

const HEAD_LIMIT = 4096;
export type RevocationHead = Readonly<{ sha256: string; retired: boolean }>;

function observeHead(db: Database, anchor: RevocationAnchor, enrollmentId: string): RevocationHead {
  const rows = db.query(`SELECT CASE WHEN length(CAST(enrollment_id AS BLOB)) = 32 THEN enrollment_id ELSE '' END AS id,
    retired_revision AS revision
    FROM retired_enrollments ORDER BY enrollment_id COLLATE BINARY LIMIT ?`).all(HEAD_LIMIT + 1) as
      Array<{ id: string; revision: number }>;
  if (rows.length > HEAD_LIMIT || rows.some(row => !isId(row.id) ||
      !Number.isSafeInteger(row.revision) || row.revision < 1)) throw Error("Revocation head unavailable");
  const hash = createHash("sha256").update(JSON.stringify(["SYNAPSE/revocation-head/v1", anchor.storeId, VERSION]));
  let retired = false;
  for (const { id, revision } of rows) {
    hash.update(JSON.stringify([id, revision]));
    retired ||= id === enrollmentId;
  }
  return Object.freeze({ sha256: hash.digest("hex"), retired });
}

function holdAuthorityNamespace(location: Location, anchor: RevocationAnchor) {
  const { authorityDir, dbPath } = resolveLocation(location);
  const native = revocationStorePlatform() === "windows_ntfs_x64"
    ? openPinnedWindowsRevocationFile(authorityDir, anchor) : null;
  if (revocationStorePlatform() === "windows_ntfs_x64" && (!native || native.databasePath !== dbPath)) {
    native?.close();
    throw Error("Revocation store was not pinned");
  }
  return {
    authorityDir, dbPath,
    check() {
      if (native) native.check();
      else if (ownerIdentity(authorityDir, true) !== anchor.directoryIdentity ||
          ownerIdentity(dbPath, false) !== anchor.fileIdentity) throw Error("Revocation store was replaced");
    },
    close: () => native?.close(),
  };
}

function readPinnedAuthority<T>(location: Location, anchor: RevocationAnchor,
    read: (db: Database, exactAuthority: string, expected: RevocationAnchor) => T): T | null {
  if (revocationStorePlatform() === "unsupported_platform") return null;
  let held: ReturnType<typeof holdAuthorityNamespace> | undefined, db: Database | undefined;
  try {
    const expected = { ...anchor };
    if (!isId(expected.storeId)) return null;
    const namespace = holdAuthorityNamespace(location, expected);
    held = namespace;
    held.check();
    const reader = new Database(held.dbPath, { readonly: true, create: false, strict: true });
    db = reader;
    const result = reader.transaction(() => {
      pin(reader, expected);
      return read(reader, namespace.authorityDir, expected);
    }).deferred();
    reader.close(true);
    db = undefined;
    held.check();
    held.close();
    held = undefined;
    return result;
  } catch {
    try { db?.close(true); held?.close(); } catch { /* Keep any active native handle until process exit. */ }
    return null;
  }
}

/** A read-only snapshot for independent review. Its hash is not itself a trusted freshness anchor. */
export function inspectRevocationHead(location: Location, anchor: RevocationAnchor,
    enrollmentId: string): RevocationHead | null {
  if (!isId(enrollmentId)) return null;
  return readPinnedAuthority(location, anchor, (db, _directory, expected) => observeHead(db, expected, enrollmentId));
}

type ReviewedAuthority = Readonly<{
  enrollmentId: string;
  revocationHeadSha256: string;
  verifiesInstalledBinding: (pinnedAuthorityDir: string) => boolean;
}>;
type ReviewStoreRefusal = { state: "authority_unavailable" | "head_mismatch" | "binding_mismatch" };
const reviewUnavailable = (): ReviewStoreRefusal => ({ state: "authority_unavailable" });
const validReview = (review: ReviewedAuthority) => isId(review.enrollmentId) &&
  /^[a-f0-9]{64}$/.test(review.revocationHeadSha256) && typeof review.verifiesInstalledBinding === "function";

function reviewCurrentHead(db: Database, directory: string, anchor: RevocationAnchor,
    review: ReviewedAuthority): { state: "verified"; head: RevocationHead } | ReviewStoreRefusal {
  const head = observeHead(db, anchor, review.enrollmentId);
  if (head.sha256 !== review.revocationHeadSha256) return { state: "head_mismatch" };
  if (!review.verifiesInstalledBinding(directory)) return { state: "binding_mismatch" };
  return { state: "verified", head };
}

export function readReviewedEnrollment(location: Location, anchor: RevocationAnchor, review: ReviewedAuthority):
    { state: "reviewed"; retirement: Retired | null } | ReviewStoreRefusal {
  if (!validReview(review)) return reviewUnavailable();
  return readPinnedAuthority(location, anchor, (db, directory, expected) => {
    const current = reviewCurrentHead(db, directory, expected, review);
    if (current.state !== "verified") return current;
    const enrollmentId = review.enrollmentId;
    const row = db.query("SELECT retired_revision FROM retired_enrollments WHERE enrollment_id = ?").get(enrollmentId) as
      { retired_revision: number } | null;
    if (Boolean(row) !== current.head.retired) throw Error("Inconsistent retirement snapshot");
    return { state: "reviewed", retirement: row ? { state: "retired", enrollmentId,
      retiredRevision: row.retired_revision } : null } as const;
  }) ?? reviewUnavailable();
}

/** The caller must pin the anchor independently of the gateway backup. null means unavailable. */
export function openRevocationStore(location: Location, anchor: RevocationAnchor) {
  const platform = revocationStorePlatform();
  if (platform === "unsupported_platform") return null;
  const expected = { ...anchor };
  let held: ReturnType<typeof holdAuthorityNamespace> | undefined;
  let reader: Database | undefined, writable: Database | undefined;
  try {
    if (!isId(expected.storeId)) return null;
    const namespace = holdAuthorityNamespace(location, expected);
    held = namespace;
    const { check, dbPath, authorityDir } = namespace;
    check();
    reader = new Database(dbPath, { readonly: true, create: false, strict: true });
    pin(reader, expected);
    reader.close(true);
    reader = undefined;
    check();
    const db = new Database(dbPath, { readwrite: true, create: false, strict: true });
    writable = db;
    setDurability(db);
    pin(db, expected);
    const lookup = db.query("SELECT retired_revision FROM retired_enrollments WHERE enrollment_id=?");
    const insert = db.query(`
      INSERT INTO retired_enrollments VALUES (?, ?)
      ON CONFLICT(enrollment_id) DO NOTHING
    `);
    function get(enrollmentId: string): Retired | null {
      const row = lookup.get(enrollmentId) as { retired_revision: number } | null;
      return row ? { state: "retired", enrollmentId, retiredRevision: row.retired_revision } : null;
    }
    const persist = db.transaction((enrollmentId: string, currentRevision: number) => {
      insert.run(enrollmentId, currentRevision + 1);
      const receipt = get(enrollmentId);
      if (!receipt) throw Error("Retirement receipt missing");
      return receipt;
    });
    let open = true, sqliteClosed = false;
    return Object.freeze({
      read(enrollmentId: string): Receipt {
        if (!open || !isId(enrollmentId)) return unavailable();
        try {
          check();
          return get(enrollmentId) ?? { state: "unknown" };
        } catch { return unavailable(); }
      },
      retire(enrollmentId: string, currentRevision: number): Retired | Unavailable {
        if (!open || !isId(enrollmentId) || !Number.isSafeInteger(currentRevision) ||
            currentRevision < 0 || currentRevision >= Number.MAX_SAFE_INTEGER) return unavailable();
        // Returning from immediate() means COMMIT succeeded. A retry returns the
        // original receipt; no time, positive proof, operation stop, or effect is inferred.
        try { check(); return persist.immediate(enrollmentId, currentRevision); } catch { return unavailable(); }
      },
      retireReviewed(review: ReviewedAuthority, currentRevision: number):
          { state: "retired" | "already_retired"; receipt: Retired; successorHeadSha256: string } |
          { state: "outcome_unknown" } | ReviewStoreRefusal {
        if (!open || !validReview(review) || !Number.isSafeInteger(currentRevision) ||
            currentRevision < 0 || currentRevision >= Number.MAX_SAFE_INTEGER) return reviewUnavailable();
        let attempted = false;
        try {
          check();
          return db.transaction(() => {
            const current = reviewCurrentHead(db, authorityDir, expected, review);
            if (current.state !== "verified") return current;
            const enrollmentId = review.enrollmentId, prior = get(enrollmentId);
            if (Boolean(prior) !== current.head.retired) throw Error("Inconsistent retirement snapshot");
            check();
            if (prior) return { state: "already_retired", receipt: prior,
              successorHeadSha256: current.head.sha256 } as const;
            // Compare the trusted head and exact signed binding, append the
            // tombstone, and calculate the successor in one SQLite transaction.
            attempted = true;
            insert.run(enrollmentId, currentRevision + 1);
            const receipt = get(enrollmentId);
            const successor = observeHead(db, expected, enrollmentId);
            if (!receipt || !successor.retired) throw Error("Retirement snapshot unavailable");
            return { state: "retired", receipt, successorHeadSha256: successor.sha256 } as const;
          }).immediate();
        } catch {
          // Includes ambiguity during COMMIT. No fresh head is disclosed.
          return attempted ? { state: "outcome_unknown" } : reviewUnavailable();
        }
      },
      readHead(enrollmentId: string): RevocationHead | null {
        if (!open || !isId(enrollmentId)) return null;
        try {
          check();
          const head = db.transaction(() => observeHead(db, expected, enrollmentId)).deferred();
          check();
          return head;
        } catch { return null; }
      },
      /** Synchronous fixed enrollment publication, linearized against retire() on this SQLite file.
       *  No SQLite writes are made here and this is not an admission or cross-resource transaction. */
      withEnrollmentHead<T>(enrollmentId: string, expectedSha256: string,
          publish: (pinnedAuthorityDir: string) => T): T | null {
        if (!open || !isId(enrollmentId) || !/^[a-f0-9]{64}$/.test(expectedSha256)) return null;
        check();
        return db.transaction(() => {
          const head = observeHead(db, expected, enrollmentId);
          if (head.retired || head.sha256 !== expectedSha256) return null;
          check();
          return publish(authorityDir);
        }).immediate();
      },
      close(): void {
        open = false;
        // Do not release the native path pin unless SQLite has closed fully.
        if (!sqliteClosed) { db.close(true); sqliteClosed = true; }
        namespace.close();
      },
    });
  } catch {
    try {
      reader?.close(true);
      writable?.close(true);
      held?.close();
    } catch { /* Retain the native pin until process exit if SQLite close is uncertain. */ }
    return null;
  }
}
