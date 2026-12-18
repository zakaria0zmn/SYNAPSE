// Source-only opt-in: this does not attach a device principal to the normal gateway.
import { realpathSync } from "node:fs";
import type { BridgeConfig } from "../config.ts";
import { holdReviewedOwnerFile } from "./owner-management.ts";
import { prepareDeviceFixtureAdmission } from "./fixture-admission.ts";
import { bindDeviceLoopback } from "./loopback.ts";
import { preparePairedReadiness } from "./paired-readiness.ts";

export function prepareLocalDeviceStartup(config: BridgeConfig, reviewPath: string, expectedSha: string,
    pairOptions?: Readonly<{ path: string; pin: string }>) {
  if (config.host !== "127.0.0.1" || config.publicUrl !== "http://127.0.0.1" || config.accessProfile !== "workspace" ||
      config.lab || config.largePrivateDownloads || config.retention.enabled ||
      !Number.isSafeInteger(config.port) || config.port < 0 || config.port > 65535 ||
      (config.port > 0 && config.port < 1024) || Object.keys(config.agents).length || Object.keys(config.exec.env).length ||
      Object.values(config.workspaces).some(ws => !ws.readOnly || ws.allowExec !== false)) {
    throw Error("Device startup requires an explicit loopback-only read-only workspace gateway");
  }
  const pinned = holdReviewedOwnerFile(reviewPath, expectedSha);
  let paired: ReturnType<typeof preparePairedReadiness> | undefined;
  const release = () => { try { paired?.release(); } finally { pinned.close(); } };
  try {
    const { location, revocationAnchor, review } = pinned;
    if (config.dataDir !== location.gatewayDataDir || realpathSync(config.dataDir) !== location.gatewayDataDir) {
      throw Error("Gateway data location does not match the owner review");
    }
    pinned.bindTopology();
    pinned.check();
    if (pairOptions) paired = preparePairedReadiness(pinned, expectedSha, pairOptions.path, pairOptions.pin);
    const wallOrigin = Date.now(), monotonicOrigin = performance.now();
    let lastWall = wallOrigin, fencedTime = false;
    const admission = prepareDeviceFixtureAdmission({
      mode: "disposable-loopback", ...location, revocationAnchor, ...review, reviewedEnrollment: review,
      ...(paired ? { pairedOnly: true } as const : {}),
      readLocalControl() {
        pinned.check();
        const wall = Date.now(), elapsed = performance.now() - monotonicOrigin;
        if (wall < lastWall || Math.abs(wall - wallOrigin - elapsed) > 2000) fencedTime = true;
        lastWall = wall;
        return { active: !fencedTime, revision: review.authorityRevision, nowSeconds: Math.floor(wall / 1000) };
      },
    });
    if (!admission) throw Error("Device proof policy is unavailable");
    let used = false, closed = false, transferred = false;
    return Object.freeze({
      async start(gatewayVersion: string) {
        if (used || closed) throw Error("Local device startup is not reusable");
        used = true;
        pinned.check();
        const loopback = paired ? await paired.start(admission, gatewayVersion) :
          bindDeviceLoopback(admission, "local-device", review.capability === "gateway_ready_v1" ? gatewayVersion : undefined);
        transferred = true;
        return Object.freeze({
          origin: loopback.origin, close: () => loopback.close(), releaseBoot: release,
        });
      },
      close() {
        if (closed || transferred) return;
        closed = true;
        admission.fence();
        admission.close();
        release();
      },
    });
  } catch (error) { release(); throw error; }
}
