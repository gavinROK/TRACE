import type { DeviceClassification, InfraDeviceCategory } from "./infra-types";

export interface DetectedLocalNetwork {
  interfaceName?: string;
  localAddress?: string;
  subnetCidr: string | null;
  gateway?: string;
  /** Every range TRACE may look at, and where that permission comes from. */
  scopes: string[];
  scopeSource: "configured" | "local-interface" | "none";
}

export interface DiscoveryCandidate {
  ip: string;
  mac?: string;
  vendorGuess?: string;
  isGateway: boolean;
  alreadyKnown: boolean;
  existingDeviceId?: string;
  existingDeviceName?: string;
  suggestedName: string;
  suggestedCategory: InfraDeviceCategory;
  /** Set when TRACE did not see the hardware address itself: the enrolled device that did. */
  macSeenBy?: string;
  /** What TRACE concluded it is, with how sure it is and why. */
  identity?: DeviceClassification;
  /** A device TRACE already has, seen here at an address it did not have for it. */
  recognized?: { deviceId: string; name: string; by: string; strength: "strong" | "likely"; previousAddress?: string };
}

export interface NetworkScanResult extends DetectedLocalNetwork {
  scannedAt: string;
  usedNmap: boolean;
  /** How hosts outside the neighbour table were found. */
  sweep: "nmap" | "tcp";
  candidates: DiscoveryCandidate[];
}
