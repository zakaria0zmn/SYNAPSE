import { openRevocationStore, revocationStorePlatform, type RevocationAnchor } from "./revocation-store.ts";

export type DeviceAuthorityStartup =
  | Readonly<{ mode: "disabled" }>
  | Readonly<{ mode: "required"; authorityDir: string; anchor: RevocationAnchor }>;

export class DeviceAuthorityStartupRefusal extends Error {
  readonly code = "device_authority_unavailable";
  constructor() { super("Device authority is unavailable; device functionality must remain disabled"); }
}

type DeviceDenial =
  | "device_revoked"
  | "device_identity_not_established"
  | "device_authority_unavailable";

/**
 * Inert startup gate: takes an independent install pin outside the gateway
 * restore set, never creates authority or grants access. Not called by cmdServe.
 */
export function prepareDeviceAuthority(spec: DeviceAuthorityStartup, gatewayDataDir: string) {
  if (spec?.mode === "disabled") return { state: "disabled" } as const;
  if (spec?.mode !== "required" || revocationStorePlatform() === "unsupported_platform") {
    throw new DeviceAuthorityStartupRefusal();
  }
  const store = openRevocationStore({ authorityDir: spec.authorityDir, gatewayDataDir }, spec.anchor);
  if (!store) throw new DeviceAuthorityStartupRefusal();
  return Object.freeze({
    state: "revocation_only" as const,
    check(enrollmentId: string): { allow: false; reason: DeviceDenial } {
      const receipt = store.read(enrollmentId);
      if (receipt.state === "retired") return { allow: false, reason: "device_revoked" };
      if (receipt.state === "unknown") return { allow: false, reason: "device_identity_not_established" };
      return { allow: false, reason: "device_authority_unavailable" };
    },
    close: () => store.close(),
  });
}
