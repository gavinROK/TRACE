import "reflect-metadata";
import { InfraDeviceCategory, InfraManagementProtocol } from "@prisma/client";
import { mapExecutorToDeviceDto, type VenyaExecutorSummary } from "./venya-inventory.mapping";

describe("mapExecutorToDeviceDto", () => {
  const executor: VenyaExecutorSummary = {
    id: "web-server-3",
    hostname: "web-server-3.lan",
    online: true,
    last_heartbeat: "2026-11-26T00:00:00Z",
    status: "active",
  };

  it("uses the executor id as both the device name and its single managed address", () => {
    const dto = mapExecutorToDeviceDto(executor);
    expect(dto.name).toBe("web-server-3");
    expect(dto.ipAddresses).toEqual(["web-server-3"]); // DevicePollingService host = ipAddresses[0] = VenyaConnector target.host
  });

  it("declares the VENYA_AGENT protocol and a sane default category + tag", () => {
    const dto = mapExecutorToDeviceDto(executor);
    expect(dto.managementProtocols).toEqual([InfraManagementProtocol.VENYA_AGENT]);
    expect(dto.category).toBe(InfraDeviceCategory.PHYSICAL_SERVER);
    expect(dto.tags).toContain("venya");
  });
});
