// One transport for the existing disposable fixture and explicit staged local-device read.
import { prepareDeviceFixtureAdmission, type DeviceFixtureStartup } from "./fixture-admission.ts";

const MAX_BODY = 1024;
const FIXTURE = Object.freeze({ status: "ok", synthetic: true, value: "SYNAPSE-P09-DISPOSABLE" });

async function readSmallJson(request: Request): Promise<unknown> {
  const length = Number(request.headers.get("content-length"));
  if (request.headers.get("content-type") !== "application/json" || !Number.isSafeInteger(length) ||
      length < 2 || length > MAX_BODY || !request.body) return null;
  const stream = request.body.getReader(), bytes = new Uint8Array(length);
  let used = 0;
  try {
    for (;;) {
      const part = await stream.read();
      if (part.done) break;
      if (used + part.value.length > length) {
        await stream.cancel();
        return null;
      }
      bytes.set(part.value, used);
      used += part.value.length;
    }
    return used === length ? JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) : null;
  } catch { return null; }
  finally { stream.releaseLock(); }
}

const json = (body: unknown, status = 200): Response =>
  Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
const denied = (): Response => json({ error: "fixture_access_denied" }, 403);

export function bindDeviceLoopback(admission: NonNullable<ReturnType<typeof prepareDeviceFixtureAdmission>>,
    surface: "fixture" | "local-device", readyVersion?: string) {
  if (readyVersion !== undefined && (surface !== "local-device" ||
      !/^(0|[1-9][0-9]{0,3})\.(0|[1-9][0-9]{0,3})\.(0|[1-9][0-9]{0,3})$/.test(readyVersion))) {
    throw Error("Invalid local readiness version");
  }
  const prefix = surface === "local-device" ? "/_device" : "/_fixture";
  const forwarded = ["forwarded", "via", "x-forwarded-for", "x-forwarded-host", "x-forwarded-proto", "x-real-ip"];
  try {
    const server = Bun.serve({
      hostname: "127.0.0.1", port: 0, idleTimeout: 5, maxRequestBodySize: MAX_BODY,
      async fetch(request, listener) {
        if (request.method !== "POST" || request.headers.has("origin") ||
            request.headers.get("host") !== `127.0.0.1:${listener.port}` ||
            listener.requestIP(request)?.address !== "127.0.0.1" ||
            (surface === "local-device" && forwarded.some(name => request.headers.has(name)))) return denied();
        const url = new URL(request.url);
        if (url.search || (url.pathname !== prefix + "/challenge" && url.pathname !== prefix + "/read")) {
          return json({ error: "not_found" }, 404);
        }
        const body = await readSmallJson(request);
        if (url.pathname === prefix + "/read") {
          const admitted = admission.admitFixtureRead(body);
          if (admitted?.capability === "owned_fixture_read") return json(FIXTURE);
          if (admitted?.capability === "gateway_ready_v1" && readyVersion !== undefined) {
            return json({ status: "ok", capability: "gateway_ready_v1", ready: true, version: readyVersion });
          }
          return denied();
        }
        const challenge = admission.issue(body);
        return challenge ? json(challenge) : denied();
      },
    });
    const origin = `http://127.0.0.1:${server.port}`;
    let closing: Promise<void> | undefined;
    return Object.freeze({
      origin,
      close() {
        return closing ??= (async () => {
          admission.fence();
          await server.stop(true);
          admission.close();
        })();
      },
    });
  } catch {
    // Local startup still owns this admission until binding succeeds.
    if (surface === "fixture") admission.close();
    throw Error(surface === "fixture" ? "Disposable device fixture listener is unavailable" :
      "Requested loopback device listener is unavailable");
  }
}


export function startDeviceFixture(options: DeviceFixtureStartup = { mode: "disabled" }) {
  const admission = prepareDeviceFixtureAdmission(options);
  return admission ? bindDeviceLoopback(admission, "fixture") : null;
}
