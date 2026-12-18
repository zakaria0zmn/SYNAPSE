// Not an admission path. This local command manages an already installed, individually
// reviewed device record and does not read a gateway config, open its DB, or start a server.
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { readInstalledFixtureGrant, verifySignedFixtureGrant } from "./fixture-admission.ts";
import type { OwnerEnrollmentReview } from "./owner-enrollment.ts";
import { openRevocationStore, readReviewedEnrollment, type RevocationAnchor } from "./revocation-store.ts";
import { holdWindowsDeviceClientKey, holdWindowsDeviceOwnerReview, holdWindowsPairedTlsInputs } from "./windows-revocation-lease.ts";

const REVIEW_FILE = "device-owner-review.json";
const DEVICE_KEY_FILE = "device-client-key.pk8";
const MAX_BYTES = 4096;
const refusal = (reason: string) => ({ state: "refused", reason });
const ambiguous = () => ({ state: "outcome_unknown" });
const reject = (): never => { throw Error("Owner review unavailable"); };
const hash = (data: Buffer) => createHash("sha256").update(data).digest("hex");
const hex = (value: unknown, n: number): value is string =>
  typeof value === "string" && value.length === n && /^[a-f0-9]+$/.test(value);
const revision = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value < Number.MAX_SAFE_INTEGER;
const fields = (value: unknown, keys: readonly string[]): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value) &&
  Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));

function exactAbsolute(path: unknown): path is string {
  return typeof path === "string" && path.length <= 2048 && !path.includes("\0") && isAbsolute(path) &&
    (process.platform !== "win32" || /^[a-zA-Z]:\\/.test(path)) && resolve(path) === path;
}
function parseReview(bytes: Buffer, expectedSha: string) {
  if (bytes.length === 0 || bytes.length > MAX_BYTES || hash(bytes) !== expectedSha) return reject();
  const document: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  if (!fields(document, ["version", "authorityDir", "gatewayDataDir", "revocationAnchor", "review"]) ||
      !exactAbsolute(document.authorityDir) || !exactAbsolute(document.gatewayDataDir) ||
      !fields(document.revocationAnchor, ["storeId", "directoryIdentity", "fileIdentity"])) return reject();
  const reviewKeys = ["enrollmentId", "ownerSpkiSha256", "deviceSpkiSha256",
    "enrollmentSha256", "revocationHeadSha256", "authorityRevision"];
  const scoped = document.version === 2;
  if ((!scoped && document.version !== 1) || !fields(document.review, scoped ? [...reviewKeys, "capability"] : reviewKeys) ||
      (scoped && document.review.capability !== "gateway_ready_v1")) return reject();
  const { storeId, directoryIdentity, fileIdentity } = document.revocationAnchor;
  const pin = process.platform === "win32" ? /^[a-f0-9]{16}:[a-f0-9]{32}:[a-f0-9]{16}$/ :
    /^[0-9]{1,30}:[0-9]{1,30}$/;
  if (!hex(storeId, 32) || typeof directoryIdentity !== "string" || !pin.test(directoryIdentity) ||
      typeof fileIdentity !== "string" || !pin.test(fileIdentity)) return reject();
  const revocationAnchor: RevocationAnchor = { storeId, directoryIdentity, fileIdentity };
  const { enrollmentId, deviceSpkiSha256, ownerSpkiSha256, enrollmentSha256, authorityRevision, revocationHeadSha256 } =
    document.review;
  if (!hex(enrollmentId, 32) || !hex(deviceSpkiSha256, 64) || !hex(ownerSpkiSha256, 64) ||
      !hex(enrollmentSha256, 64) || !hex(revocationHeadSha256, 64) || !revision(authorityRevision)) return reject();
  const review: OwnerEnrollmentReview = { enrollmentId, deviceSpkiSha256, ownerSpkiSha256,
    enrollmentSha256, authorityRevision, revocationHeadSha256, ...(scoped ? { capability: "gateway_ready_v1" } : {}) };
  return { location: { authorityDir: document.authorityDir, gatewayDataDir: document.gatewayDataDir }, revocationAnchor, review };
}

function posixLineage(dir: string): string[] {
  if (realpathSync(dir) !== dir) return reject();
  const ids: string[] = [];
  for (let part = dir;; part = dirname(part)) {
    const st = lstatSync(part, { bigint: true });
    if (!st.isDirectory()) return reject(); // includes any redirected ancestor
    ids.push(`${st.dev}:${st.ino}`);
    if (dirname(part) === part) break;
  }
  return ids;
}

function openPosixReview(path: string) {
  const uid = process.getuid?.();
  if (uid === undefined || !constants.O_NOFOLLOW || realpathSync(path) !== path) return reject();
  const directory = dirname(path), dir = lstatSync(directory, { bigint: true }), before = lstatSync(path, { bigint: true });
  if (!dir.isDirectory() || dir.uid !== BigInt(uid) || (dir.mode & 0o077n) !== 0n || !before.isFile()) return reject();
  const original = posixLineage(directory);
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  let separated: undefined | Readonly<{ dirs: string[]; paths: string[][] }>;
  const privateFile=(time: typeof before)=>{
    const held = fstatSync(fd, { bigint: true });
    if (!held.isFile() || held.dev !== time.dev || held.ino !== time.ino || held.nlink !== 1n ||
        held.uid !== BigInt(uid) || (held.mode & 0o077n) !== 0n || held.size !== time.size ||
        held.ctimeNs !== time.ctimeNs || held.size < 1n || held.size > BigInt(MAX_BYTES)) return reject();
    return held;
  };
  function check() {
    const seen = lstatSync(directory, { bigint: true });
    if (seen.uid !== BigInt(uid!) || (seen.mode & 0o077n) !== 0n ||
        JSON.stringify(posixLineage(directory)) !== JSON.stringify(original) ||
        realpathSync(path) !== path) return reject();
    privateFile(lstatSync(path, { bigint: true }));
    privateFile(before);
    if (separated && JSON.stringify(separated.dirs.map(posixLineage)) !== JSON.stringify(separated.paths)) return reject();
  }
  try {
    const held = privateFile(before);
    const bytes = Buffer.alloc(Number(held.size) + 1);
    let used = 0;
    while (used < bytes.length) {
      const part = readSync(fd, bytes, used, bytes.length - used, used);
      if (part === 0) break;
      used += part;
    }
    if (BigInt(used) !== held.size) return reject();
    check();
    return {
      descriptor: bytes.subarray(0, used), check,
      bindSeparatedDirectories(authorityDir: string, gatewayDataDir: string) {
        if (separated) return reject();
        const dirs = [directory, authorityDir, gatewayDataDir];
        const paths = dirs.map(posixLineage);
        for (const a of paths) for (const b of paths) {
          if (a !== b && b.includes(a[0]!)) return reject();
        }
        separated = { dirs, paths };
        check();
      },
      close: () => closeSync(fd),
    };
  } catch (error) { closeSync(fd); throw error; }
}

/** Retain the same exact private review input for local management or staged startup. */
export function holdReviewedOwnerFile(path: string, expectedSha: string) {
  if (!hex(expectedSha, 64) || !exactAbsolute(path) || basename(path) !== REVIEW_FILE) return reject();
  const held = process.platform === "win32" ? holdWindowsDeviceOwnerReview(dirname(path)) : openPosixReview(path);
  try {
    const reviewed = parseReview(held.descriptor, expectedSha);
    return { ...reviewed, check: held.check, close: held.close,
      bindTopology: () => held.bindSeparatedDirectories(reviewed.location.authorityDir, reviewed.location.gatewayDataDir) };
  } catch (error) { held.close(); throw error; }
}

/** Open only the explicitly selected fixed private key leaf. Never create or export one. */
export function holdExplicitDeviceKey(path: string) {
  if (!exactAbsolute(path) || basename(path) !== DEVICE_KEY_FILE) return reject();
  return process.platform === "win32" ? holdWindowsDeviceClientKey(dirname(path)) : openPosixReview(path);
}

/** Explicit paired readiness only: fixed owner-private role inputs. */
export function holdPairedTlsInputs(path: string, role: "gateway" | "device") {
  if (!["gateway", "device"].includes(role) ||
      !exactAbsolute(path) || basename(path) !== role + "-tls-review.json") return reject();
  if (process.platform === "win32") {
    // Keep all existing entry points on their installed runtime. Only the explicit
    // paired role path may use the individually approved patched Windows build.
    // The qualification runner must independently verify the executable bytes.
    if (process.arch !== "x64" || Bun.version !== "1.4.5" ||
        Bun.revision !== "a7733435cf40429e3b35c36072769df2052b80f1") return reject();
    return holdWindowsPairedTlsInputs(dirname(path), role);
  }
  const review = openPosixReview(path);
  try {
    const key = openPosixReview(join(dirname(path), role + "-tls-key.pem"));
    return Object.freeze({
      review: review.descriptor, key: key.descriptor,
      bind: (authority: string, gateway: string) => {
        review.bindSeparatedDirectories(authority, gateway);
        key.bindSeparatedDirectories(authority, gateway);
      },
      check: () => { review.check(); key.check(); },
      close() {
        key.descriptor.fill(0);
        try { key.close(); } finally { review.close(); }
      },
    });
  } catch (error) { review.close(); throw error; }
}

function parseArgs(argv: string[]) {
  // This subcommand does not use the general parser: ordering, flags, and
  // arity are literal so duplicate and unexpected options cannot be ignored.
  const [operation, reviewFlag, path, digestFlag, expectedSha, confirmation, enrollmentId] = argv;
  if (reviewFlag !== "--review" || digestFlag !== "--review-sha256" ||
      !hex(expectedSha, 64) || !exactAbsolute(path) || basename(path) !== REVIEW_FILE) return null;
  if (argv.length === 5 && operation === "status") return { operation, path, expectedSha } as const;
  if (argv.length === 7 && operation === "revoke" && confirmation === "--confirm-enrollment" && hex(enrollmentId, 32))
    return { operation, path, expectedSha, enrollmentId } as const;
  return null;
}

export function deviceOwnerOperation(argv: string[]) {
  const request = parseArgs(argv);
  if (!request) return refusal("usage");
  let held: ReturnType<typeof holdReviewedOwnerFile> | undefined;
  let possiblyRetired = false;
  try {
    held = holdReviewedOwnerFile(request.path, request.expectedSha);
    const namespace = held;
    const { location, revocationAnchor, review } = held;
    if (request.operation === "revoke" && request.enrollmentId !== review.enrollmentId) return refusal("confirmation_mismatch");
    held.bindTopology();
    held.check();
    const storeReview = {
      enrollmentId: review.enrollmentId, revocationHeadSha256: review.revocationHeadSha256,
      verifiesInstalledBinding(pinnedDirectory: string) {
        namespace.check();
        try {
          const { grant } = verifySignedFixtureGrant(readInstalledFixtureGrant(pinnedDirectory), { ...review, revocationAnchor });
          return grant.enrollmentId === review.enrollmentId && grant.authorityRevision === review.authorityRevision;
        } catch { return false; }
      },
    };
    const status = readReviewedEnrollment(location, revocationAnchor, storeReview);
    if (status.state !== "reviewed") return refusal(status.state);
    if (request.operation === "status") return { state: status.retirement ? "retired" : "not_retired",
      enrollmentId: review.enrollmentId, retirement: status.retirement }; // no admission claim
    const store = openRevocationStore(location, revocationAnchor);
    if (!store) return refusal("authority_unavailable");
    let result: ReturnType<typeof store.retireReviewed>;
    try {
      result = store.retireReviewed(storeReview, review.authorityRevision);
      possiblyRetired = result.state === "retired" || result.state === "outcome_unknown";
    } finally { store.close(); }
    if (result.state === "retired" || result.state === "already_retired" || result.state === "outcome_unknown") return result;
    return refusal(result.state);
  } catch {
    return possiblyRetired ? ambiguous() : refusal("review_unavailable");
  } finally {
    if (held) {
      try { held.close(); }
      catch { return possiblyRetired ? ambiguous() : refusal("review_unavailable"); }
    }
  }
}

export function runDeviceOwnerCommand(argv: string[]) {
  const outcome = deviceOwnerOperation(argv);
  console.log(JSON.stringify(outcome));
  process.exitCode = outcome.state === "outcome_unknown" ? 2 : outcome.state === "refused" ? 1 : 0;
}
