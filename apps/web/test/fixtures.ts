import type { InfraDeviceDetail, InfraDeviceSummary } from "@/lib/infra-types";

/** A device as the list shows it. Everything not given is the plainest value it could have. */
export function device(over: Partial<InfraDeviceSummary> = {}): InfraDeviceSummary {
  return {
    id: "d1",
    environmentId: "env1",
    name: "web-1",
    category: "SERVER",
    manufacturer: null,
    model: null,
    operatingSystem: null,
    osVersion: null,
    ipAddresses: ["10.0.0.5"],
    macAddresses: [],
    managementPort: null,
    managementProtocols: [],
    tags: [],
    enrollmentStatus: "DISCOVERED",
    onlineState: "UNKNOWN",
    lastContactAt: null,
    discoverySource: null,
    discoveredAt: "2026-11-29T10:00:00Z",
    updatedAt: "2026-11-29T10:00:00Z",
    parentDevice: null,
    children: [],
    identity: null,
    confirmedFields: [],
    ...over,
  } as InfraDeviceSummary;
}

export function deviceDetail(over: Partial<InfraDeviceDetail> = {}): InfraDeviceDetail {
  return { ...device(), notes: null, ...over } as InfraDeviceDetail;
}
