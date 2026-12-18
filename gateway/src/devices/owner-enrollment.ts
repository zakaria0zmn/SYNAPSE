// Explicit local provisioning only; no startup, network, generic grant, or enrollment listener.
import { randomBytes } from "node:crypto";
import { closeSync, fsyncSync, linkSync, lstatSync, openSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  DEVICE_FIXTURE_GRANT_MAX_BYTES, DEVICE_FIXTURE_GRANT_MAX_SECONDS, DEVICE_FIXTURE_INSTALL_NAME,
  verifySignedFixtureGrant,
} from "./fixture-admission.ts";
import { inspectRevocationHead, openRevocationStore, type RevocationAnchor } from "./revocation-store.ts";

export type OwnerEnrollmentReview = Readonly<{
  enrollmentId: string;
  enrollmentSha256: string;
  ownerSpkiSha256: string;
  deviceSpkiSha256: string;
  authorityRevision: number;
  revocationHeadSha256: string;
  // Absent is the legacy one-read scope, not a wildcard or a scope upgrade.
  capability?: "gateway_ready_v1";
}>;
type LocalControl = Readonly<{ active: boolean; revision: number; nowSeconds: number }>;
type ReviewOptions = Readonly<{
  mode: "local-owner-install";
  authorityDir: string; gatewayDataDir: string;
  revocationAnchor: RevocationAnchor;
  // Distinct owner-side inputs. Never derive these pins from the proposal or
  // from the currently opened authority DB during installation.
  review: OwnerEnrollmentReview;
  readLocalControl: () => LocalControl | null;
}>;
export type OwnerEnrollmentOptions = Readonly<{ mode: "disabled" }> | ReviewOptions;

type Refusal = Readonly<{ state: "refused"; reason:
  "review_mismatch" | "control_unavailable" | "authority_unavailable" |
  "retired" | "head_mismatch" | "already_installed" }>;
type Uncertain = Readonly<{ state: "outcome_unknown" }>;
type Ready = Readonly<{ state: "ready"; review: OwnerEnrollmentReview }>;
type Installed = Readonly<{ state: "installed"; review: OwnerEnrollmentReview }>;
const disabled = Object.freeze({ state: "disabled" } as const);
const unknown: Uncertain = Object.freeze({ state: "outcome_unknown" });
const refused = (reason: Refusal["reason"]): Refusal => Object.freeze({ state: "refused", reason });
const hex = (value: unknown, length: number): value is string => typeof value === "string" &&
  value.length === length && /^[0-9a-f]+$/.test(value);
const tick = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) &&
  value >= 0 && value <= Number.MAX_SAFE_INTEGER - DEVICE_FIXTURE_GRANT_MAX_SECONDS;
const absent = (error: unknown) => (error as { code?: string } | null)?.code === "ENOENT";

function checkProposal(bytes: Uint8Array | undefined, options: ReviewOptions) {
  const { enrollmentId, enrollmentSha256, ownerSpkiSha256, deviceSpkiSha256,
    authorityRevision, revocationHeadSha256, capability } = options.review;
  const review = Object.freeze({ enrollmentId, enrollmentSha256, ownerSpkiSha256,
    deviceSpkiSha256, authorityRevision, revocationHeadSha256, ...(capability === undefined ? {} : { capability }) });
  if ((capability !== undefined && capability !== "gateway_ready_v1") || !(bytes instanceof Uint8Array) || bytes.byteLength < 1 || bytes.byteLength > DEVICE_FIXTURE_GRANT_MAX_BYTES ||
      !hex(review.enrollmentId, 32) || !hex(review.ownerSpkiSha256, 64) || !hex(review.deviceSpkiSha256, 64) ||
      !hex(review.enrollmentSha256, 64) || !hex(review.revocationHeadSha256, 64) || !tick(review.authorityRevision)) {
    throw Error("Incomplete owner review");
  }
  const snapshot = Buffer.from(bytes);
  const location = Object.freeze({ authorityDir: options.authorityDir, gatewayDataDir: options.gatewayDataDir });
  const anchor = Object.freeze({ ...options.revocationAnchor });
  const { grant } = verifySignedFixtureGrant(snapshot, { ...review, revocationAnchor: anchor });
  if (grant.enrollmentId !== review.enrollmentId || grant.authorityRevision !== review.authorityRevision) {
    throw Error("Approved identity or revision changed");
  }
  return { snapshot, review, location, anchor, expiresAt: grant.expiresAt, readControl: options.readLocalControl };
}
type Checked = ReturnType<typeof checkProposal>;

function trustedTick(checked: Checked, floor = 0): number | null {
  try {
    const control = checked.readControl();
    if (!control || control.active !== true || control.revision !== checked.review.authorityRevision ||
        !tick(control.nowSeconds) || control.nowSeconds < floor || control.nowSeconds >= checked.expiresAt ||
        checked.expiresAt - control.nowSeconds > DEVICE_FIXTURE_GRANT_MAX_SECONDS) return null;
    return control.nowSeconds;
  } catch { return null; }
}

function assess(checked: Checked): Ready | Refusal {
  const { location, anchor, review } = checked;
  const head = inspectRevocationHead(location, anchor, review.enrollmentId);
  if (!head) return refused("authority_unavailable");
  if (head.sha256 !== review.revocationHeadSha256) return refused("head_mismatch");
  if (head.retired) return refused("retired");
  return Object.freeze({ state: "ready", review });
}

function proposal(bytes: Uint8Array | undefined, options?: OwnerEnrollmentOptions) {
  if (!options || options.mode === "disabled") return disabled;
  if (options.mode !== "local-owner-install") return refused("review_mismatch");
  try { return checkProposal(bytes, options); } catch { return refused("review_mismatch"); }
}

/** No file is created or changed; success says this exact grant is ready, not a device admission. */
export function preflightOwnerEnrollment(bytes?: Uint8Array, options?: OwnerEnrollmentOptions) {
  const checked = proposal(bytes, options);
  if ("state" in checked) return checked;
  if (trustedTick(checked) === null) return refused("control_unavailable");
  return assess(checked);
}

/**
 * Publish one fixed file only, within the pinned owner-only authority directory.
 * Stage, sync, hard-link exclusively, and remove the staging link. No replacement,
 * retry on unknown, route publication, or update of the independently retained pin.
 * Incomplete publication remains fail closed by the existing single-link/bytes reader.
 */
export function installOwnerEnrollment(bytes?: Uint8Array, options?: OwnerEnrollmentOptions) {
  const checked = proposal(bytes, options);
  if ("state" in checked) return checked;
  const floor = trustedTick(checked);
  if (floor === null) return refused("control_unavailable");
  const ready = assess(checked); // Wrong or unavailable head must not enter a writable connection.
  if (ready.state !== "ready") return ready;
  const { location, anchor, review, snapshot } = checked;
  const store = openRevocationStore(location, anchor);
  if (!store) return refused("authority_unavailable");

  let outcome: Installed | Refusal | Uncertain = refused("authority_unavailable");
  let attempted = false;
  try {
    outcome = store.withEnrollmentHead(review.enrollmentId, review.revocationHeadSha256, directory => {
      if (trustedTick(checked, floor) === null) return refused("control_unavailable");
      const target = join(directory, DEVICE_FIXTURE_INSTALL_NAME);
      try { lstatSync(target); return refused("already_installed"); }
      catch (error) { if (!absent(error)) throw error; }

      const stage = join(directory, ".syna-enrollment-" + randomBytes(12).toString("hex"));
      let stageOwned = false, linked = false;
      attempted = true;
      try {
        const fd = openSync(stage, "wx", 0o600);
        stageOwned = true;
        try { writeFileSync(fd, snapshot); fsyncSync(fd); }
        finally { closeSync(fd); }
        try { linkSync(stage, target); linked = true; }
        catch (error) {
          if ((error as { code?: string })?.code !== "EEXIST") throw error;
        }
      } finally { if (stageOwned) unlinkSync(stage); }
      if (!linked) return refused("already_installed");
      if (process.platform !== "win32") {
        const dir = openSync(directory, "r");
        try { fsyncSync(dir); } finally { closeSync(dir); }
      }
      return Object.freeze({ state: "installed", review }) as Installed;
    }) ?? refused("head_mismatch");
  } catch {
    outcome = attempted ? unknown : refused("authority_unavailable");
  } finally {
    try { store.close(); } catch { outcome = attempted ? unknown : refused("authority_unavailable"); }
  }
  return outcome;
}
