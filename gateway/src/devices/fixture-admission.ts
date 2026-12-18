// Disposable device-principal admission. Not wired to cmdServe or any existing route.
import { createHash, createPublicKey, randomBytes, verify } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { join } from "node:path";
import { openRevocationStore, type RevocationAnchor } from "./revocation-store.ts";

export const DEVICE_FIXTURE_GRANT_MAX_BYTES = 4096;
export const DEVICE_FIXTURE_GRANT_MAX_SECONDS = 60;
export const DEVICE_FIXTURE_INSTALL_NAME = "device-fixture-enrollment.json";
export type DeviceReadCapability = "owned_fixture_read" | "gateway_ready_v1";
export const DEVICE_READ_CHALLENGE_SECONDS = 10;
export const PAIRED_READY_PROOF_DOMAIN = "SYNAPSE/device/paired-ready/v1";
export const deviceReadDomain = (capability: DeviceReadCapability) => capability === "gateway_ready_v1"
  ? "SYNAPSE/device/local-gateway-ready/v1" : "SYNAPSE/disposable/device-fixture-read/v1";
const hex = (value: unknown, n: number): value is string =>
  typeof value === "string" && value.length === n && /^[0-9a-f]+$/.test(value);
const tick = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 &&
  value <= Number.MAX_SAFE_INTEGER - DEVICE_FIXTURE_GRANT_MAX_SECONDS;
const digest = (input: Buffer): string => createHash("sha256").update(input).digest("hex");
const opaqueId = (): string => randomBytes(16).toString("hex");
const unavailable = () => Error("Disposable device fixture authority is unavailable");

function fields(value: unknown, names: readonly string[]): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).length === names.length && names.every(name => Object.hasOwn(value, name));
}

export type FixtureGrant = Readonly<{
  enrollmentId: string; authorityStoreId: string; authorityRevision: number; expiresAt: number;
  ownerSpki: string; deviceSpki: string; capability: DeviceReadCapability;
}>;

export function fixtureOwnerApprovalMessage(grant: FixtureGrant): Buffer {
  const domain = grant.capability === "gateway_ready_v1"
    ? "SYNAPSE/device/owner-gateway-ready/v1" : "SYNAPSE/disposable/owner-fixture-grant/v1";
  return Buffer.from(JSON.stringify([domain, grant.enrollmentId,
    grant.authorityStoreId, grant.authorityRevision, grant.expiresAt, grant.ownerSpki, grant.deviceSpki,
    grant.capability]));
}

// Intentionally not the gateway's OAuth/bypass Principal.
export type FixtureDevicePrincipal = Readonly<{
  kind: "disposable_device"; enrollmentId: string; authorityRevision: number;
  authorityStoreId: string; capability: DeviceReadCapability;
}>;

type LocalControl = Readonly<{ active: boolean; revision: number; nowSeconds: number }>;
export type DeviceFixtureStartup =
  | Readonly<{ mode: "disabled" }>
  | Readonly<{
    mode: "disposable-loopback"; authorityDir: string; gatewayDataDir: string;
    revocationAnchor: RevocationAnchor;
    enrollmentSha256: string; ownerSpkiSha256: string; capability?: DeviceReadCapability;
    pairedOnly?: true;
    // Optional only for the independently retained, reviewed install format.
    reviewedEnrollment?: Readonly<{
      enrollmentId: string; deviceSpkiSha256: string; revocationHeadSha256: string;
    }>;
    // Process-local, fixture-only authority; never populated from a request or the gateway DB.
    readLocalControl: () => LocalControl;
  }>;

const GRANT_FIELDS = ["enrollmentId", "authorityStoreId", "authorityRevision", "expiresAt",
  "ownerSpki", "deviceSpki", "capability"] as const;

export function readInstalledFixtureGrant(authorityDir: string): Buffer {
  const path = join(authorityDir, DEVICE_FIXTURE_INSTALL_NAME);
  const before = lstatSync(path, { bigint: true });
  if (!before.isFile() || before.nlink !== 1n || before.size < 1n || before.size > BigInt(DEVICE_FIXTURE_GRANT_MAX_BYTES)) {
    throw unavailable();
  }
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const held = fstatSync(fd, { bigint: true });
    if (!held.isFile() || held.nlink !== 1n || held.dev !== before.dev || held.ino !== before.ino ||
        held.birthtimeNs !== before.birthtimeNs || held.size !== before.size) throw unavailable();
    const bytes = Buffer.alloc(Number(held.size) + 1);
    let used = 0;
    while (used < bytes.length) {
      const part = readSync(fd, bytes, used, bytes.length - used, used);
      if (!part) break;
      used += part;
    }
    if (used !== Number(held.size)) throw unavailable();
    return bytes.subarray(0, used);
  } finally { closeSync(fd); }
}

function publicKey(spki: string) {
  const raw = Buffer.from(spki, "hex");
  const key = createPublicKey({ key: raw, format: "der", type: "spki" });
  if (key.type !== "public" || key.asymmetricKeyType !== "ed25519" ||
      !key.export({ format: "der", type: "spki" }).equals(raw)) throw unavailable();
  return key;
}

type FixtureOptions = Extract<DeviceFixtureStartup, { mode: "disposable-loopback" }>;
/** Same exact signed bytes and canonical Ed25519 checks for install and fixture admission. */
export function verifySignedFixtureGrant(bytes: Buffer, options: Readonly<{
  enrollmentSha256: string; ownerSpkiSha256: string; deviceSpkiSha256?: string; capability?: DeviceReadCapability;
  revocationAnchor: Pick<RevocationAnchor, "storeId">;
}>) {
  if (bytes.length < 1 || bytes.length > DEVICE_FIXTURE_GRANT_MAX_BYTES ||
      digest(bytes) !== options.enrollmentSha256) throw unavailable();
  const file: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  if (!fields(file, ["grant", "ownerSignature"]) || !hex(file.ownerSignature, 128) ||
      !fields(file.grant, GRANT_FIELDS)) throw unavailable();
  const data = file.grant, capability = options.capability ?? "owned_fixture_read";
  if (capability !== "owned_fixture_read" && capability !== "gateway_ready_v1") throw unavailable();
  if (!hex(data.enrollmentId, 32) || data.authorityStoreId !== options.revocationAnchor.storeId ||
      !tick(data.authorityRevision) || !tick(data.expiresAt) || !hex(data.ownerSpki, 88) ||
      !hex(data.deviceSpki, 88) || data.capability !== capability || data.ownerSpki === data.deviceSpki ||
      digest(Buffer.from(data.ownerSpki, "hex")) !== options.ownerSpkiSha256 ||
      (options.deviceSpkiSha256 !== undefined &&
      digest(Buffer.from(data.deviceSpki, "hex")) !== options.deviceSpkiSha256)) throw unavailable();
  const grant: FixtureGrant = Object.freeze({
    enrollmentId: data.enrollmentId, authorityStoreId: options.revocationAnchor.storeId,
    authorityRevision: data.authorityRevision, expiresAt: data.expiresAt, ownerSpki: data.ownerSpki,
    deviceSpki: data.deviceSpki, capability,
  });
  if (!verify(null, fixtureOwnerApprovalMessage(grant), publicKey(grant.ownerSpki),
      Buffer.from(file.ownerSignature, "hex"))) throw unavailable();
  return { grant, device: publicKey(grant.deviceSpki) };
}

/** Verifies the independent install grant and owns its pinned revocation lease. */
export function prepareDeviceFixtureAdmission(options: DeviceFixtureStartup = { mode: "disabled" }) {
  if (options.mode === "disabled") return null;
  if (options.mode !== "disposable-loopback" || !hex(options.enrollmentSha256, 64) ||
      !hex(options.ownerSpkiSha256, 64) || typeof options.readLocalControl !== "function") throw unavailable();
  const opened = openRevocationStore(options, options.revocationAnchor);
  if (!opened) throw unavailable();
  const store = opened;

  try {
    const review = options.reviewedEnrollment === undefined ? undefined : { ...options.reviewedEnrollment };
    if ((options.pairedOnly && options.capability !== "gateway_ready_v1") ||
        (options.capability === "gateway_ready_v1" && !review) ||
        (review && (!hex(review.enrollmentId, 32) || !hex(review.deviceSpkiSha256, 64) ||
        !hex(review.revocationHeadSha256, 64)))) throw unavailable();
    const { grant, device } = verifySignedFixtureGrant(readInstalledFixtureGrant(options.authorityDir),
      { ...options, ...(review ? { deviceSpkiSha256: review.deviceSpkiSha256 } : {}) });
    if (review && grant.enrollmentId !== review.enrollmentId) throw unavailable();
    const bootId = opaqueId(), readLocalControl = options.readLocalControl;
    const enrollmentSha256 = options.enrollmentSha256;
    const principal: FixtureDevicePrincipal = Object.freeze({
      kind: "disposable_device", enrollmentId: grant.enrollmentId, authorityStoreId: grant.authorityStoreId,
      authorityRevision: grant.authorityRevision, capability: grant.capability,
    });
    let latest = -1, fenced = false;
    let pending: { id: string; message: string; expiresAt: number; channel?: string } | null = null;
    const validChannel = (channel?: string) => options.pairedOnly ? hex(channel, 64) : channel === undefined;

    function current(): number | null {
      if (fenced) return null;
      try {
        const { active, revision, nowSeconds } = readLocalControl();
        if (active === true && revision === grant.authorityRevision &&
            tick(nowSeconds) && nowSeconds >= latest && nowSeconds < grant.expiresAt) {
          latest = nowSeconds;
          // Unknown here means "no known tombstone", not permission. The
          // pinned signed grant AND fresh device proof establish eligibility.
          if (review) {
            const head = store.readHead(grant.enrollmentId);
            if (head && !head.retired && head.sha256 === review.revocationHeadSha256) return latest;
          } else if (store.read(grant.enrollmentId).state === "unknown") return latest;
        }
      } catch { /* The trusted local view is unavailable. */ }
      fenced = true;
      return null;
    }

    const first = current();
    if (first === null || grant.expiresAt - first > DEVICE_FIXTURE_GRANT_MAX_SECONDS) throw unavailable();

    return Object.freeze({
      issue(body: unknown, channel?: string): { id: string; message: string } | null {
        if (!validChannel(channel)) return null;
        const now = current();
        if (now === null || !fields(body, ["enrollmentId"]) || body.enrollmentId !== grant.enrollmentId ||
            (pending && now < pending.expiresAt)) return null;
        const id = opaqueId(), expiresAt = Math.min(now + DEVICE_READ_CHALLENGE_SECONDS, grant.expiresAt);
        const message = JSON.stringify([channel ? PAIRED_READY_PROOF_DOMAIN : deviceReadDomain(grant.capability), bootId, id,
          enrollmentSha256, grant.enrollmentId, grant.authorityStoreId,
          grant.authorityRevision, expiresAt, grant.capability, ...(channel ? [channel] : [])]);
        pending = { id, message, expiresAt, channel };
        return { id, message };
      },
      admitFixtureRead(body: unknown, channel?: string): FixtureDevicePrincipal | null {
        if (!validChannel(channel) || !pending || pending.channel !== channel) return null;
        const now = current();
        if (now === null || !fields(body, ["id", "signature"]) || !hex(body.id, 32) ||
            !hex(body.signature, 128) || body.id !== pending.id) return null;
        const challenge = pending;
        pending = null; // A matching attempt consumes the challenge, including a refused proof.
        if (now >= challenge.expiresAt) return null;
        try {
          if (!verify(null, Buffer.from(challenge.message), device, Buffer.from(body.signature, "hex"))) return null;
        } catch { return null; }
        // No await between local owner/revocation recheck and issuing the
        // caller's one fixed read-only decision. Not a distributed fence.
        const afterProof = current();
        return afterProof !== null && afterProof < challenge.expiresAt ? principal : null;
      },
      fence(): void { fenced = true; pending = null; },
      close(): void {
        fenced = true;
        pending = null;
        store.close();
      },
    });
  } catch {
    store.close();
    throw unavailable();
  }
}
