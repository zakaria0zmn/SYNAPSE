// Separate paired readiness transport. Source-only, POSIX disposable scope; no HTTP, forwarding or MCP.
import { constants, createHash, createPrivateKey, createPublicKey, sign, X509Certificate } from "node:crypto";
import type { Socket } from "node:net";
import { checkServerIdentity, connect, createServer, type TLSSocket } from "node:tls";
import { DEVICE_READ_CHALLENGE_SECONDS, PAIRED_READY_PROOF_DOMAIN, type prepareDeviceFixtureAdmission } from "./fixture-admission.ts";
import { holdPairedTlsInputs, holdReviewedOwnerFile } from "./owner-management.ts";

const HOST = "127.0.0.1", ALPN = "synapse-paired-ready/1", MAX_FRAME = 1024, DEADLINE_MS = 5000;
const GATEWAY_NAME = "synapse-gateway.p09.invalid", DEVICE_NAME = "synapse-device.p09.invalid";
const SCOPE = "gateway_ready_v1";
type Role = "gateway" | "device";
type Owner = ReturnType<typeof holdReviewedOwnerFile>;
type Admission = NonNullable<ReturnType<typeof prepareDeviceFixtureAdmission>>;
const deny = (): never => { throw Error("Paired readiness refused"); };
const refused = Object.freeze({ state: "refused" });
const hex = (v: unknown, n: number): v is string => typeof v === "string" && v.length === n && /^[a-f0-9]+$/.test(v);
const exact = (v: unknown, fields: string[]): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v) &&
  Object.keys(v).length === fields.length && fields.every(f => Object.hasOwn(v, f));
const digest = (data: Buffer) => createHash("sha256").update(data).digest("hex");
const BIND_CODES = new Set(["EADDRINUSE", "EADDRNOTAVAIL", "EACCES", "EMFILE", "ENFILE",
  "ERR_INVALID_ARG_TYPE", "ERR_NOT_IMPLEMENTED", "ERR_OSSL_PEM_NO_START_LINE", "ERR_SSL_PEM_LIB",
  "ERR_SSL_NO_CERTIFICATE_ASSIGNED", "ERR_OSSL_X509_KEY_VALUES_MISMATCH"]);
function bindRefused(error?: unknown, timedOut = false) {
  const code = error && typeof error === "object" && "code" in error ? error.code : null;
  const category = timedOut ? "timeout" : typeof code === "string" && BIND_CODES.has(code) ? code : "unclassified";
  return Error("Paired listener unavailable (" + category + ")");
}
const versionOK = (v: unknown): v is string => typeof v === "string" &&
  /^(0|[1-9][0-9]{0,3})\.(0|[1-9][0-9]{0,3})\.(0|[1-9][0-9]{0,3})$/.test(v);
const readJSON = (bytes: Buffer): unknown => JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
const noTicket = () => {
  if (!Number.isInteger(constants.SSL_OP_NO_TICKET) || constants.SSL_OP_NO_TICKET === 0) return deny();
  return constants.SSL_OP_NO_TICKET;
};

function certIdentity(pem: unknown, role: Role) {
  if (typeof pem !== "string" || pem.length > 1500 ||
      !/^-----BEGIN CERTIFICATE-----\n[A-Za-z0-9+/=\n]+\n-----END CERTIFICATE-----\n?$/.test(pem)) return deny();
  const cert = new X509Certificate(pem);
  const name = role === "gateway" ? GATEWAY_NAME : DEVICE_NAME;
  if (cert.checkHost(name, { subject: "never", wildcards: false }) !== name ||
      cert.publicKey.asymmetricKeyType !== "ed25519") return deny();
  return { pem, certSha256: digest(cert.raw), spki: digest(cert.publicKey.export({ type: "spki", format: "der" })), name };
}

function prepareRole(role: Role, path: string, pin: string, owner: Owner, ownerPin: string) {
  if (!hex(pin, 64) || !hex(ownerPin, 64) || owner.review.capability !== SCOPE) return deny();
  const held = holdPairedTlsInputs(path, role);
  try {
    held.bind(owner.location.authorityDir, owner.location.gatewayDataDir);
    held.check();
    if (digest(held.review) !== pin) return deny();
    const input = readJSON(held.review);
    if (!exact(input, ["version","role","ownerReviewSha256","ownCertPem","peerCertPem","ownCertSha256","peerCertSha256","peerSpkiSha256"]) ||
        input.version !== 1 || input.role !== role || input.ownerReviewSha256 !== ownerPin) return deny();
    const own = certIdentity(input.ownCertPem, role);
    const peer = certIdentity(input.peerCertPem, role === "gateway" ? "device" : "gateway");
    const proofKey = createPrivateKey(held.key);
    const localSpki = digest(createPublicKey(proofKey).export({ type: "spki", format: "der" }));
    if (own.certSha256 !== input.ownCertSha256 || peer.certSha256 !== input.peerCertSha256 ||
        peer.spki !== input.peerSpkiSha256 || own.spki !== localSpki || peer.spki === own.spki ||
        (role === "gateway" ? peer.spki : own.spki) !== owner.review.deviceSpkiSha256 ||
        proofKey.asymmetricKeyType !== "ed25519") return deny();
    return { held, own, peer, proofKey, role, owner };
  } catch (error) { held.close(); throw error; }
}
type Pair = ReturnType<typeof prepareRole>;
const tlsOptions = (pair: Pair) => ({
  key: pair.held.key, cert: pair.own.pem, ca: [pair.peer.pem],
  minVersion: "TLSv1.3" as const, maxVersion: "TLSv1.3" as const,
  secureOptions: noTicket(), ALPNProtocols: [ALPN], rejectUnauthorized: true,
});

function authenticate(socket: TLSSocket, pair: Pair): string {
  pair.held.check();
  pair.owner.check();
  const cert = socket.getPeerCertificate();
  if (!socket.authorized || socket.getProtocol() !== "TLSv1.3" || socket.isSessionReused() !== false ||
      socket.alpnProtocol !== ALPN || socket.remoteAddress !== HOST ||
      !Buffer.isBuffer(cert.raw) || digest(cert.raw) !== pair.peer.certSha256 ||
      checkServerIdentity(pair.peer.name, cert) !== undefined) return deny();
  const gateway = pair.role === "gateway" ? pair.own : pair.peer;
  const device = pair.role === "device" ? pair.own : pair.peer;
  const { review, revocationAnchor } = pair.owner;
  const context = createHash("sha256").update(JSON.stringify([ALPN, gateway.certSha256, device.certSha256,
    review.enrollmentId, review.enrollmentSha256, revocationAnchor.storeId, review.authorityRevision, SCOPE])).digest();
  const exported = socket.exportKeyingMaterial(32, "EXPORTER-SYNAPSE-paired-ready-v1", context);
  try {
    if (!Buffer.isBuffer(exported) || exported.length !== 32 || !exported.some(byte => byte !== 0)) return deny();
    return createHash("sha256").update(context).update(exported).digest("hex");
  } finally { if (Buffer.isBuffer(exported)) exported.fill(0); }
}

function frame(socket: TLSSocket, value: unknown, end = false) {
  const data = Buffer.from(JSON.stringify(value));
  if (data.length < 2 || data.length > MAX_FRAME) return deny();
  const out = Buffer.alloc(data.length + 4);
  out.writeUInt32BE(data.length); data.copy(out, 4);
  if (end) socket.end(out);
  else socket.write(out);
}
function receive(socket: TLSSocket): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let got = Buffer.alloc(0);
    const cleanup = () => {
      socket.pause(); socket.off("data", onData); socket.off("close", onClose); socket.off("end", onClose);
    };
    const onClose = () => { cleanup(); reject(Error("Paired readiness socket ended")); };
    const onData = (data: Buffer) => {
      if (got.length + data.length > MAX_FRAME + 4) return onClose();
      got = Buffer.concat([got, data]);
      if (got.length < 4) return;
      const length = got.readUInt32BE();
      if (length < 2 || length > MAX_FRAME || got.length > length + 4) return onClose();
      if (got.length !== length + 4) return;
      try { const value = readJSON(got.subarray(4)); cleanup(); resolve(value); }
      catch { onClose(); }
    };
    if (socket.destroyed) return onClose();
    socket.on("data", onData); socket.once("close", onClose); socket.once("end", onClose); socket.resume();
  });
}
function lifetime(socket: Socket) {
  const timer = setTimeout(() => socket.destroy(), DEADLINE_MS);
  socket.once("close", () => clearTimeout(timer));
  socket.on("error", () => socket.destroy());
}

export function preparePairedReadiness(owner: Owner, ownerPin: string, roleReview: string, rolePin: string) {
  const pair = prepareRole("gateway", roleReview, rolePin, owner, ownerPin);
  let started = false;
  return Object.freeze({
    async start(admission: Admission, version: string) {
      if (started || !versionOK(version)) return deny();
      started = true;
      const rawSockets = new Set<Socket>(), live = new Set<TLSSocket>();
      const server = (() => {
        try { return createServer({ ...tlsOptions(pair), requestCert: true, handshakeTimeout: 2500 }); }
        catch (error) { pair.held.key.fill(0); throw bindRefused(error); }
      })();
      server.maxConnections = 2;
      server.on("connection", socket => {
        rawSockets.add(socket); lifetime(socket); socket.once("close", () => rawSockets.delete(socket));
      });
      server.on("tlsClientError", (_error, socket) => socket.destroy());
      server.on("secureConnection", socket => {
        if (live.size >= 2) { socket.destroy(); return; }
        live.add(socket); lifetime(socket); socket.once("close", () => live.delete(socket));
        void (async () => {
          try {
            const binding = authenticate(socket, pair);
            let input = await receive(socket);
            if (exact(input, ["op", "enrollmentId"]) && input.op === "challenge") {
              const next = admission.issue({ enrollmentId: input.enrollmentId }, binding);
              if (!next) { frame(socket, refused, true); return; }
              // Arm the one next bounded read before we transmit the challenge.
              const read = receive(socket);
              frame(socket, { state: "challenge", ...next });
              input = await read;
            }
            const granted = exact(input, ["op", "id", "signature"]) && input.op === "read" &&
              admission.admitFixtureRead({ id: input.id, signature: input.signature }, binding);
            frame(socket, granted && granted.capability === SCOPE
              ? { state: "read", capability: SCOPE, ready: true, version } : refused, true);
          } catch { socket.destroy(); }
        })();
      });
      try {
        await new Promise<void>((ok, fail) => {
          const cleanup = () => {
            clearTimeout(timer); server.off("listening", onListen); server.off("error", onError);
          };
          const onError = (error: Error) => { cleanup(); fail(bindRefused(error)); };
          const onListen = () => { cleanup(); ok(); };
          const timer = setTimeout(() => {
            cleanup();
            server.on("error", () => {});
            server.close(() => {});
            for (const socket of rawSockets) socket.destroy();
            for (const socket of live) socket.destroy();
            fail(bindRefused(undefined, true));
          }, DEADLINE_MS);
          server.once("listening", onListen); server.once("error", onError);
          try { server.listen({ host: HOST, port: 0, exclusive: true }); }
          catch (error) { cleanup(); fail(bindRefused(error)); }
        });
      } finally {
        // Bun's server consumes these options when listening, not necessarily in createServer().
        pair.held.key.fill(0);
      }
      const addr = server.address();
      if (!addr || typeof addr === "string" || addr.address !== HOST) {
        server.close(); for (const s of rawSockets) s.destroy(); for (const s of live) s.destroy(); return deny();
      }
      let closing: Promise<void> | undefined;
      const close = () => closing ??= (async () => {
        admission.fence();
        const closed = new Promise<void>((ok, fail) => server.close(error => error ? fail(error) : ok()));
        for (const s of rawSockets) s.destroy();
        for (const s of live) s.destroy();
        await closed;
        admission.close();
      })();
      server.on("error", () => { void close().catch(() => {}); });
      return { origin: "tls://" + HOST + ":" + addr.port, close };
    },
    release: pair.held.close,
  });
}

export async function openPairedReadinessClient(origin: string, owner: Owner, ownerPin: string, roleReview: string, rolePin: string) {
  const port = Number(/^tls:\/\/127\.0\.0\.1:([1-9][0-9]{3,4})$/.exec(origin)?.[1]);
  if (!Number.isSafeInteger(port) || port < 1024 || port > 65535) return deny();
  const pair = prepareRole("device", roleReview, rolePin, owner, ownerPin);
  let socket: TLSSocket | undefined;
  try {
    socket = connect({ ...tlsOptions(pair), host: HOST, port, servername: GATEWAY_NAME,
      checkServerIdentity: (name, cert) => name === GATEWAY_NAME
        ? checkServerIdentity(GATEWAY_NAME, cert) : Error("Unexpected gateway name") });
    const connection = socket;
    lifetime(connection);
    await new Promise<void>((ok, fail) => {
      const onClose = () => { connection.off("secureConnect", onSecure); fail(Error("Paired TLS unavailable")); };
      const onSecure = () => { connection.off("close", onClose); ok(); };
      connection.once("secureConnect", onSecure); connection.once("close", onClose);
    });
    const binding = authenticate(connection, pair);
    // Source PEM must survive until the TLS implementation consumes it.
    // Any connect, timeout or authentication failure reaches held.close().
    pair.held.key.fill(0);
    if (connection.remotePort !== port) return deny();
    async function exchange(request: unknown): Promise<unknown> {
      const response = receive(connection);
      frame(connection, request);
      return response;
    }
    return Object.freeze({
      async challenge() {
        const { review, revocationAnchor } = owner;
        const offered = await exchange({ op: "challenge", enrollmentId: review.enrollmentId });
        if (!exact(offered, ["state", "id", "message"]) || offered.state !== "challenge" ||
            !hex(offered.id, 32) || typeof offered.message !== "string") return deny();
        const tuple: unknown = JSON.parse(offered.message);
        if (!Array.isArray(tuple) || tuple.length !== 10 || JSON.stringify(tuple) !== offered.message) return deny();
        const [domain, boot, id, pin, enroll, storeId, revision, expires, scope, channel] = tuple;
        const now = Math.floor(Date.now()/1000);
        if (domain !== PAIRED_READY_PROOF_DOMAIN || !hex(boot, 32) || id !== offered.id ||
            pin !== review.enrollmentSha256 || enroll !== review.enrollmentId || storeId !== revocationAnchor.storeId ||
            revision !== review.authorityRevision || !Number.isSafeInteger(expires) || expires <= now ||
            expires > now + DEVICE_READ_CHALLENGE_SECONDS || scope !== SCOPE || channel !== binding) return deny();
        pair.held.check(); owner.check();
        return { id, signature: sign(null, Buffer.from(offered.message), pair.proofKey).toString("hex") };
      },
      // The fixed request is also used by the synthetic cross-channel denial test.
      async read(proof: { id: string; signature: string }) {
        if (!hex(proof.id, 32) || !hex(proof.signature, 128)) return deny();
        return await exchange({ op: "read", id: proof.id, signature: proof.signature });
      },
      close() { connection.destroy(); pair.held.close(); },
    });
  } catch (error) { socket?.destroy(); pair.held.close(); throw error; }
}

export async function runPairedReadinessClient(args: string[]) {
  let owner: Owner | undefined, client: Awaited<ReturnType<typeof openPairedReadinessClient>> | undefined;
  let result: unknown = refused;
  try {
    const [action, originFlag, origin, reviewFlag, review, pinFlag, pin, tlsFlag, tls, shaFlag, sha] = args;
    if (args.length !== 11 || action !== "paired-read" || originFlag !== "--origin" || !origin ||
        reviewFlag !== "--review" || !review || pinFlag !== "--review-sha256" || !pin ||
        tlsFlag !== "--device-tls-review" || !tls || shaFlag !== "--device-tls-sha256" || !sha) return deny();
    owner = holdReviewedOwnerFile(review, pin);
    owner.bindTopology();
    client = await openPairedReadinessClient(origin, owner, pin, tls, sha);
    const got = await client.read(await client.challenge());
    if (exact(got, ["state","capability","ready","version"]) && got.state === "read" &&
        got.capability === SCOPE && got.ready === true && versionOK(got.version)) {
      result = { state: "read", capability: SCOPE, ready: true, version: got.version };
    }
  } catch { /* sanitized refusal only */ }
  finally {
    try { client?.close(); } catch { result = refused; }
    try { owner?.close(); } catch { result = refused; }
    console.log(JSON.stringify(result));
    process.exitCode = result === refused ? 1 : 0;
  }
}
