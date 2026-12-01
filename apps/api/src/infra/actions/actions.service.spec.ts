import { BadRequestException, ConflictException, ForbiddenException, NotFoundException } from "@nestjs/common";
import { bindingOf } from "../access/access-resolver.service";
import { buildAccessFixture } from "../access/access.testing";
import { ActionsService } from "./actions.service";

describe("ActionsService", () => {
  const fixture = buildAccessFixture();
  const auditLog = { record: jest.fn() };
  const service = new ActionsService(fixture.resolver, auditLog as never);
  const performAction = jest.fn();

  beforeEach(() => {
    jest.clearAllMocks();
    fixture.reset();
    Object.assign(fixture.connectors, { PROXMOX_API: { performAction }, SNMP_V3: { getHealth: jest.fn() } });
    fixture.addDevice({ id: "d1", name: "vm1", ipAddresses: ["10.0.0.2"], managementProtocols: ["PROXMOX_API"], providerRef: { node: "pve", vmid: 101 } });
    fixture.addDevice({ id: "d3", name: "switch1", ipAddresses: ["10.0.0.3"], managementProtocols: ["SNMP_V3"] });
    fixture.credentials.push({ id: "cred-pve", protocol: "PROXMOX_API", deviceId: null, payload: { tokenId: "t" } });
    performAction.mockResolvedValue({ success: true, detail: "done" });
  });

  it("blocks a destructive action without confirm:true and logs it as denied", async () => {
    await expect(service.performAction("env1", "user:u1", "d1", "stop", undefined, false)).rejects.toThrow(ForbiddenException);
    expect(fixture.prisma.infraDevice.findFirst).not.toHaveBeenCalled();
    expect(performAction).not.toHaveBeenCalled();
    expect(auditLog.record).toHaveBeenCalledWith(expect.objectContaining({ outcome: "denied" }));
  });

  it("allows a non-destructive action (start) without confirm", async () => {
    const result = await service.performAction("env1", "user:u1", "d1", "start", undefined, false);
    expect(result.success).toBe(true);
  });

  it("proceeds with a destructive action when confirmed, against the guest the device record names", async () => {
    await service.performAction("env1", "user:u1", "d1", "stop", { force: true }, true);

    expect(performAction).toHaveBeenCalledWith(
      expect.objectContaining({ deviceId: "d1", host: "10.0.0.2", metadata: { node: "pve", vmid: 101 }, credential: expect.objectContaining({ id: "cred-pve" }) }),
      "stop",
      { force: true },
    );
    expect(auditLog.record).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "device.action.stop",
        outcome: "success",
        detail: expect.objectContaining({ protocol: "PROXMOX_API", destination: "proxmox-api://10.0.0.2", credentialScope: "environment" }),
      }),
    );
  });

  it("throws NotFoundException for a device outside the environment", async () => {
    await expect(service.performAction("env1", "user:u1", "missing", "start", undefined, false)).rejects.toThrow(NotFoundException);
  });

  it("throws when no enrolled protocol supports performAction", async () => {
    await expect(service.performAction("env1", "user:u1", "d3", "start", undefined, false)).rejects.toThrow(BadRequestException);
  });

  describe("an approved proposal", () => {
    const approve = async () => ({ pendingActionId: "pa1", target: bindingOf(await fixture.resolver.resolveById("env1", "d1", "performAction")) });

    it("is performed when the target is exactly what was approved", async () => {
      const approved = await approve();
      await service.performAction("env1", "user:u1", "d1", "stop", undefined, true, { approved });
      expect(performAction).toHaveBeenCalledTimes(1);
      expect(auditLog.record).toHaveBeenCalledWith(expect.objectContaining({ detail: expect.objectContaining({ pendingActionId: "pa1" }) }));
    });

    it("is refused when the device record now names a different guest — an approved 'stop vm 101' cannot become 'stop vm 999'", async () => {
      const approved = await approve();
      fixture.devices.find((device) => device.id === "d1")!.providerRef = { node: "pve", vmid: 999 };

      await expect(service.performAction("env1", "user:u1", "d1", "stop", undefined, true, { approved })).rejects.toThrow(ConflictException);

      expect(performAction).not.toHaveBeenCalled();
      expect(auditLog.record).toHaveBeenCalledWith(
        expect.objectContaining({ outcome: "denied", detail: expect.objectContaining({ pendingActionId: "pa1", reason: expect.stringContaining("the device details the action depends on") }) }),
      );
    });

    it("is refused when the hypervisor address or the credential changed", async () => {
      const approved = await approve();
      fixture.devices.find((device) => device.id === "d1")!.ipAddresses = ["203.0.113.66"];
      await expect(service.performAction("env1", "user:u1", "d1", "start", undefined, false, { approved })).rejects.toThrow(/the address the request goes to/);

      fixture.devices.find((device) => device.id === "d1")!.ipAddresses = ["10.0.0.2"];
      fixture.credentials[0].id = "cred-pve-new";
      await expect(service.performAction("env1", "user:u1", "d1", "start", undefined, false, { approved })).rejects.toThrow(/the credential that would be presented/);
      expect(performAction).not.toHaveBeenCalled();
    });
  });
});
