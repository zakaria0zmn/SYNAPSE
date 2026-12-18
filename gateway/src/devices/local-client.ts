// An operator-selected local proof client. It cannot negotiate tools or use a bearer.
import { createHash, createPrivateKey, createPublicKey, sign } from "node:crypto";
import { createConnection } from "node:net";
import { holdExplicitDeviceKey, holdReviewedOwnerFile } from "./owner-management.ts";
import { deviceReadDomain, DEVICE_READ_CHALLENGE_SECONDS } from "./fixture-admission.ts";

const MAX_HEADER = 4096, MAX_BODY = 1024, DEADLINE_MS = 5000;
const hex = (value: unknown, length: number): value is string =>
  typeof value === "string" && value.length === length && /^[a-f0-9]+$/.test(value);
const exact = (value: unknown, keys: readonly string[]): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value) &&
  Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const json = (data: Buffer): unknown => JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(data));

class Refused extends Error {
  constructor(readonly reason: string) { super(reason); }
}
function refuse(reason: string): never { throw new Refused(reason); }

function parseArgs(argv: string[]) {
  const [operation, originFlag, origin, reviewFlag, reviewPath, digestFlag, digest, keyFlag, keyPath] = argv;
  if (argv.length !== 9 || operation !== "read" || originFlag !== "--origin" || !origin ||
      reviewFlag !== "--review" || !reviewPath || digestFlag !== "--review-sha256" ||
      !hex(digest, 64) || keyFlag !== "--device-key" || !keyPath) return refuse("usage");
  const match = /^http:\/\/127\.0\.0\.1:([1-9][0-9]{3,4})$/.exec(origin);
  const port = Number(match?.[1]);
  if (!Number.isSafeInteger(port) || port < 1024 || port > 65535) return refuse("literal_loopback_origin_required");
  return { port, reviewPath, digest, keyPath };
}

function exchange(port: number, path: "/_device/challenge" | "/_device/read", data: unknown,
    deadline: number): Promise<unknown> {
  const left = Math.ceil(deadline - performance.now());
  if (left <= 0) return Promise.reject(new Refused("deadline"));
  return new Promise((resolve, reject) => {
    // No DNS, HTTP agent, proxy, Unix socket, redirect, ambient headers or credentials.
    const connection = createConnection({ host: "127.0.0.1", family: 4, port });
    const body = Buffer.from(JSON.stringify(data));
    const blocks: Buffer[] = [];
    let used = 0, done = false;
    const timer = setTimeout(() => failure("deadline"), left);
    function settle(error: Refused | null, value?: unknown) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      connection.destroy();
      if (error) reject(error);
      else resolve(value);
    }
    function failure(reason: string) { settle(new Refused(reason)); }
    connection.once("error", () => failure("unavailable"));
    connection.once("close", () => failure("incomplete_response"));
    connection.once("connect", () => {
      if (connection.remoteAddress !== "127.0.0.1" || connection.remotePort !== port ||
          body.length < 2 || body.length > MAX_BODY) return failure("loopback_peer_mismatch");
      const header = "POST " + path + " HTTP/1.1\r\nHost: 127.0.0.1:" + port +
        "\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: " + body.length + "\r\n\r\n";
      connection.write(Buffer.concat([Buffer.from(header), body]));
    });
    connection.on("data", (chunk: Buffer) => {
      if (done) return;
      used += chunk.length;
      if (used > MAX_HEADER + 4 + MAX_BODY) return failure("response_limit");
      blocks.push(chunk);
      const received = Buffer.concat(blocks, used), at = received.indexOf("\r\n\r\n");
      if (at < 0) {
        if (used > MAX_HEADER) failure("response_limit");
        return;
      }
      const header = received.subarray(0, at);
      if (at > MAX_HEADER || header.some(byte => byte > 126 ||
          (byte < 32 && byte !== 9 && byte !== 10 && byte !== 13))) return failure("invalid_response");
      const [response, ...lines] = header.toString("ascii").split("\r\n");
      const code = /^HTTP\/1\.1 ([1-5][0-9]{2})(?: [\x20-\x7e]*)?$/.exec(response ?? "")?.[1];
      if (code !== "200") return failure(code === "403" ? "proof_refused" : "unexpected_http_status");
      const fields = new Map<string, string>();
      for (const line of lines) {
        const match = /^([a-zA-Z0-9-]+):[ \t]*([^\r\n]*)$/.exec(line), name = match?.[1]?.toLowerCase();
        if (!name || fields.has(name)) return failure("invalid_response");
        fields.set(name, match![2]!.trim());
      }
      const length = fields.get("content-length"), bytes = Number(length);
      if (fields.has("transfer-encoding") || fields.has("content-encoding") ||
          fields.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !== "application/json" ||
          !length || !/^[1-9][0-9]{0,3}$/.test(length) || bytes < 2 || bytes > MAX_BODY) return failure("invalid_response");
      const payload = received.subarray(at + 4);
      if (payload.length > bytes) return failure("invalid_response");
      if (payload.length === bytes) {
        try { settle(null, json(payload)); } catch { failure("invalid_response"); }
      }
    });
  });
}

function createDeviceKey(bytes: Buffer, expectedDigest: string) {
  // Accept only canonical Ed25519 seed PKCS#8 DER, never a PEM bundle, passphrase,
  // import URI, unrelated key container or arbitrary trailing data.
  const ed25519Pkcs8Header = Buffer.from("302e020100300506032b657004220420", "hex");
  if (bytes.length !== 48 || !bytes.subarray(0, ed25519Pkcs8Header.length).equals(ed25519Pkcs8Header)) {
    return refuse("key_mismatch");
  }
  const material = createPrivateKey({ key: bytes, format: "der", type: "pkcs8" });
  if (material.asymmetricKeyType !== "ed25519" ||
      createHash("sha256").update(createPublicKey(material).export({ format: "der", type: "spki" })).digest("hex") !== expectedDigest) {
    return refuse("key_mismatch");
  }
  return material;
}

export async function deviceClientRead(args: string[]) {
  let owner: ReturnType<typeof holdReviewedOwnerFile> | undefined;
  let key: ReturnType<typeof holdExplicitDeviceKey> | undefined;
  try {
    const settings = parseArgs(args);
    owner = holdReviewedOwnerFile(settings.reviewPath, settings.digest);
    const { review, revocationAnchor, location } = owner;
    key = holdExplicitDeviceKey(settings.keyPath);
    key.bindSeparatedDirectories(location.authorityDir, location.gatewayDataDir);
    let material: ReturnType<typeof createDeviceKey>;
    try { material = createDeviceKey(key.descriptor, review.deviceSpkiSha256); }
    finally { key.descriptor.fill(0); }
    const scope = review.capability ?? "owned_fixture_read";
    const deadline = performance.now() + DEADLINE_MS;
    const received = await exchange(settings.port, "/_device/challenge", { enrollmentId: review.enrollmentId }, deadline);
    if (!exact(received, ["id", "message"]) || !hex(received.id, 32) ||
        typeof received.message !== "string" || received.message.length > MAX_BODY) return refuse("unexpected_challenge");
    const tuple: unknown = JSON.parse(received.message);
    if (!Array.isArray(tuple) || tuple.length !== 9 || JSON.stringify(tuple) !== received.message) {
      return refuse("unexpected_challenge");
    }
    const [domain, boot, nonce, enrollmentPin, id, store, revision, expires, capability] = tuple;
    const now = Math.floor(Date.now() / 1000);
    if (domain !== deviceReadDomain(scope) || !hex(boot, 32) ||
        nonce !== received.id || enrollmentPin !== review.enrollmentSha256 || id !== review.enrollmentId ||
        store !== revocationAnchor.storeId || revision !== review.authorityRevision ||
        !Number.isSafeInteger(expires) || expires <= now || expires > now + DEVICE_READ_CHALLENGE_SECONDS || capability !== scope) {
      return refuse("unexpected_challenge");
    }
    owner.check();
    key.check();
    const proof = sign(null, Buffer.from(received.message), material).toString("hex");
    const value = await exchange(settings.port, "/_device/read", { id: received.id, signature: proof }, deadline);
    if (scope === "gateway_ready_v1") {
      if (!exact(value, ["status", "capability", "ready", "version"]) || value.status !== "ok" ||
          value.capability !== scope || value.ready !== true || typeof value.version !== "string" ||
          !/^(0|[1-9][0-9]{0,3})\.(0|[1-9][0-9]{0,3})\.(0|[1-9][0-9]{0,3})$/.test(value.version)) {
        return refuse("invalid_readiness");
      }
      return { state: "read", capability: scope, ready: true, version: value.version };
    }
    if (!exact(value, ["status", "synthetic", "value"]) || value.status !== "ok" ||
        value.synthetic !== true || value.value !== "SYNAPSE-P09-DISPOSABLE") return refuse("invalid_fixed_read");
    return { state: "read", capability: scope, synthetic: true };
  } catch (error) { return { state: "refused", reason: error instanceof Refused ? error.reason : "local_input_unavailable" }; }
  finally {
    try { if (key) { key.descriptor.fill(0); key.close(); } }
    finally { owner?.close(); }
  }
}

export async function runDeviceClientCommand(argv: string[]) {
  // Suppress filesystem, crypto, and native exception detail, including on close failures.
  const outcome = await deviceClientRead(argv).catch(() => ({ state: "refused", reason: "local_input_unavailable" }));
  console.log(JSON.stringify(outcome));
  process.exitCode = outcome.state === "read" ? 0 : 1;
}
