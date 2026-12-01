import { InfraDeviceCategory, InfraManagementProtocol } from "@prisma/client";
import type { CreateInfraDeviceDto } from "../devices/dto/create-device.dto";

/** A venya executor as returned by GET /api/v1/executors. */
export interface VenyaExecutorSummary {
  id: string;
  hostname: string;
  online: boolean;
  last_heartbeat: string | null;
  status: string;
  version?: string | null;
}

/**
 * Maps a venya executor into a TRACE device-create input. The executor id
 * becomes BOTH the device name (unique per environment) AND its single
 * managed address: DevicePollingService builds the ConnectorTarget host from
 * ipAddresses[0] and VenyaConnector keys off target.host, so the executor id
 * must live there. Category defaults to PHYSICAL_SERVER (the operator can
 * reclassify) — venya owns the real host; TRACE only tracks it. Tagged
 * "venya" so these rows are distinguishable in inventory.
 */
export function mapExecutorToDeviceDto(executor: VenyaExecutorSummary): CreateInfraDeviceDto {
  return {
    name: executor.id,
    category: InfraDeviceCategory.PHYSICAL_SERVER,
    managementProtocols: [InfraManagementProtocol.VENYA_AGENT],
    ipAddresses: [executor.id],
    tags: ["venya"],
  };
}
