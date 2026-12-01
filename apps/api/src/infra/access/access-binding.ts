import type { InfraManagementProtocol } from "@prisma/client";

/** Who carries the request to the device. */
export type AccessProvider = "DIRECT" | "VENYA";

/**
 * Everything about HOW a device will be reached for one operation, with
 * no secret in it. This is what an approval is bound to, and what a
 * command run records: the device's identity, the protocol spoken to it,
 * the provider carrying it, where the request actually goes, and which
 * credential row (and of what scope) will be presented there.
 */
export interface AccessBinding {
  deviceId: string;
  deviceName: string;
  protocol: InfraManagementProtocol;
  provider: AccessProvider;
  /** A direct route: the address. Through venya: the executor id. */
  destination: string;
  port: number | null;
  credentialId: string;
  /** "device": a credential enrolled for this device. "environment": one shared by every device in the environment. */
  credentialScope: "device" | "environment";
  /** The access route the request travels on. */
  routeId: string | null;
  /** Digest of the identity the host on that route has proved (SSH: its
   * host key). Null when none is recorded or the protocol has none. */
  hostIdentity: string | null;
  /** Digest of the device details the connector acts on beyond its
   * address (for a hypervisor guest: which node and which guest). Null
   * when the operation uses none. Without it, an approved "stop" could
   * be pointed at a different guest behind the same address. */
  context: string | null;
}
