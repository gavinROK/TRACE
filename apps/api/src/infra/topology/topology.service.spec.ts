import { BadRequestException, ConflictException, NotFoundException } from "@nestjs/common";
import { MAX_COORDINATE, TopologyService } from "./topology.service";

interface Relationship {
  id: string;
  environmentId: string;
  fromDeviceId: string;
  toDeviceId: string;
  type: string;
  kind: string;
  createdBy?: string | null;
}

/** Just enough of the database to hold devices, relationships and one layout per environment. */
function setup() {
  const devices = [
    { id: "gw", environmentId: "env1", name: "gateway", category: "ROUTER", onlineState: "ONLINE", enrollmentStatus: "ENROLLED", parentDeviceId: null, ipAddresses: ["192.0.2.1", "192.0.2.254"] },
    { id: "sw", environmentId: "env1", name: "core-switch", category: "MANAGED_SWITCH", onlineState: "ONLINE", enrollmentStatus: "DISCOVERED", parentDeviceId: null, ipAddresses: ["192.0.2.2"] },
    { id: "pve", environmentId: "env1", name: "pve1", category: "HYPERVISOR", onlineState: "ONLINE", enrollmentStatus: "ENROLLED", parentDeviceId: null, ipAddresses: ["192.0.2.10"] },
    { id: "vm", environmentId: "env1", name: "web-1", category: "VIRTUAL_MACHINE", onlineState: "OFFLINE", enrollmentStatus: "DISCOVERED", parentDeviceId: "pve", ipAddresses: [] },
    { id: "elsewhere", environmentId: "env2", name: "not-here", category: "SERVER", onlineState: "ONLINE", enrollmentStatus: "ENROLLED", parentDeviceId: null, ipAddresses: [] },
  ];
  const relationships: Relationship[] = [{ id: "r-hosts", environmentId: "env1", fromDeviceId: "pve", toDeviceId: "vm", type: "HOSTS", kind: "VERIFIED", createdBy: null }];
  const layouts = new Map<string, { environmentId: string; positions: unknown; updatedBy: string }>();
  let created = 0;

  const layoutTable = {
    findUnique: jest.fn(async ({ where }: { where: { environmentId: string } }) => layouts.get(where.environmentId) ?? null),
    upsert: jest.fn(async ({ where, create, update }: { where: { environmentId: string }; create: { environmentId: string; positions: unknown; updatedBy: string }; update: { positions: unknown; updatedBy: string } }) => {
      layouts.set(where.environmentId, layouts.has(where.environmentId) ? { environmentId: where.environmentId, ...update } : create);
    }),
    deleteMany: jest.fn(async ({ where }: { where: { environmentId: string } }) => ({ count: layouts.delete(where.environmentId) ? 1 : 0 })),
  };
  const prisma = {
    infraDevice: {
      findMany: jest.fn(async ({ where }: { where: { environmentId: string; id?: { in: string[] } } }) =>
        devices.filter((device) => device.environmentId === where.environmentId && (!where.id || where.id.in.includes(device.id))),
      ),
    },
    infraRelationship: {
      findMany: jest.fn(async ({ where }: { where: { environmentId: string } }) => relationships.filter((relationship) => relationship.environmentId === where.environmentId)),
      findFirst: jest.fn(async ({ where }: { where: { id: string; environmentId: string } }) => {
        const found = relationships.find((relationship) => relationship.id === where.id && relationship.environmentId === where.environmentId);
        const name = (id: string) => ({ name: devices.find((device) => device.id === id)!.name });
        return found ? { ...found, fromDevice: name(found.fromDeviceId), toDevice: name(found.toDeviceId) } : null;
      }),
      create: jest.fn(async ({ data }: { data: Omit<Relationship, "id"> }) => {
        const row = { id: `r-new-${++created}`, ...data };
        relationships.push(row);
        return row;
      }),
      delete: jest.fn(async ({ where }: { where: { id: string } }) => {
        relationships.splice(relationships.findIndex((relationship) => relationship.id === where.id), 1);
      }),
    },
    infraTopologyLayout: layoutTable,
    $transaction: jest.fn(async (work: (tx: { infraTopologyLayout: typeof layoutTable }) => unknown) => work({ infraTopologyLayout: layoutTable })),
  };
  const devicesService = { getDashboardSummary: jest.fn().mockResolvedValue({ totalDevices: 4, onlineDevices: 3, offlineDevices: 1, unknownStateDevices: 0 }) };
  const auditLog = { record: jest.fn().mockResolvedValue(undefined) };
  const service = new TopologyService(prisma as never, devicesService as never, auditLog as never);
  return { service, prisma, auditLog, relationships, layouts };
}

describe("TopologyService", () => {
  describe("the snapshot", () => {
    it("has every device with its first address, every relationship with where it came from, and the summary", async () => {
      const { service } = setup();
      const snapshot = await service.getSnapshot("env1");

      expect(snapshot.nodes.map((node) => [node.name, node.address])).toEqual([["gateway", "192.0.2.1"], ["core-switch", "192.0.2.2"], ["pve1", "192.0.2.10"], ["web-1", null]]);
      expect(snapshot.edges).toEqual([{ id: "r-hosts", from: "pve", to: "vm", type: "HOSTS", kind: "VERIFIED" }]);
      expect(snapshot.summary.totalDevices).toBe(4);
      expect(snapshot.layout).toEqual({ positions: {} });
    });

    it("gives back only places for devices that are still there, and nothing that is not a position", async () => {
      const { service, layouts } = setup();
      layouts.set("env1", { environmentId: "env1", updatedBy: "user:u1", positions: { gw: { x: 10, y: 20 }, removed: { x: 1, y: 2 }, sw: "sideways", pve: { x: Number.NaN, y: 0 } } });
      expect((await service.getSnapshot("env1")).layout).toEqual({ positions: { gw: { x: 10, y: 20 } } });
    });

    it("does not say who drew a connection: a program reading the map gets its kind, not a person's id", async () => {
      const { service } = setup();
      await service.addLink("env1", "user:u1", "gw", "sw");
      const edge = (await service.getSnapshot("env1")).edges.find((candidate) => candidate.kind === "MANUAL");
      expect(edge).toEqual({ id: "r-new-1", from: "gw", to: "sw", type: "CONNECTED_TO", kind: "MANUAL" });
    });
  });

  describe("a connection a person draws", () => {
    it("is recorded as theirs — MANUAL, with who drew it — and written to the audit log", async () => {
      const { service, relationships, auditLog } = setup();
      const link = await service.addLink("env1", "user:u1", "gw", "sw");

      expect(link).toEqual({ id: "r-new-1", from: "gw", to: "sw", type: "CONNECTED_TO", kind: "MANUAL" });
      expect(relationships.at(-1)).toMatchObject({ environmentId: "env1", fromDeviceId: "gw", toDeviceId: "sw", type: "CONNECTED_TO", kind: "MANUAL", createdBy: "user:u1" });
      expect(auditLog.record).toHaveBeenCalledWith(expect.objectContaining({ environmentId: "env1", actor: "user:u1", action: "topology.link.create", targetId: "r-new-1", detail: expect.objectContaining({ from: "gateway", to: "core-switch" }) }));
    });

    it("cannot join a device to itself", async () => {
      const { service, prisma } = setup();
      await expect(service.addLink("env1", "user:u1", "gw", "gw")).rejects.toBeInstanceOf(BadRequestException);
      expect(prisma.infraRelationship.create).not.toHaveBeenCalled();
    });

    it("needs both devices to be in this environment — one from another environment is as absent as one that does not exist", async () => {
      const { service, prisma } = setup();
      await expect(service.addLink("env1", "user:u1", "gw", "elsewhere")).rejects.toThrow(new NotFoundException("Device not found"));
      await expect(service.addLink("env1", "user:u1", "no-such-device", "gw")).rejects.toThrow(new NotFoundException("Device not found"));
      expect(prisma.infraRelationship.create).not.toHaveBeenCalled();
    });

    it("is refused when the two are already connected, in either direction and whoever recorded it", async () => {
      const { service } = setup();
      await service.addLink("env1", "user:u1", "gw", "sw");
      await expect(service.addLink("env1", "user:u2", "gw", "sw")).rejects.toBeInstanceOf(ConflictException);
      await expect(service.addLink("env1", "user:u2", "sw", "gw")).rejects.toBeInstanceOf(ConflictException);
      // pve1 → web-1 is on record from the hypervisor.
      await expect(service.addLink("env1", "user:u1", "vm", "pve")).rejects.toThrow(/already connected/);
    });

    it("cannot make a device hang off itself through others", async () => {
      const { service, prisma } = setup();
      await service.addLink("env1", "user:u1", "gw", "sw");
      await service.addLink("env1", "user:u1", "sw", "pve");
      // gateway → core-switch → pve1 → web-1 (the last from the hypervisor). web-1 → gateway would close the loop.
      await expect(service.addLink("env1", "user:u1", "vm", "gw")).rejects.toThrow(/already hangs off/);
      expect(prisma.infraRelationship.create).toHaveBeenCalledTimes(2);
    });
  });

  describe("removing a connection", () => {
    it("removes what a person drew, and records who removed it and whose it was", async () => {
      const { service, relationships, auditLog } = setup();
      const link = await service.addLink("env1", "user:u1", "gw", "sw");
      await service.removeLink("env1", "user:u2", link.id);

      expect(relationships.map((relationship) => relationship.id)).toEqual(["r-hosts"]);
      expect(auditLog.record).toHaveBeenLastCalledWith(expect.objectContaining({ actor: "user:u2", action: "topology.link.delete", targetId: link.id, detail: expect.objectContaining({ from: "gateway", to: "core-switch", drawnBy: "user:u1" }) }));
    });

    it("leaves what TRACE recorded itself: a person cannot delete what a hypervisor reported", async () => {
      const { service, relationships, prisma } = setup();
      await expect(service.removeLink("env1", "user:u1", "r-hosts")).rejects.toBeInstanceOf(ConflictException);
      expect(prisma.infraRelationship.delete).not.toHaveBeenCalled();
      expect(relationships).toHaveLength(1);
    });

    it("does not find a connection that belongs to another environment", async () => {
      const { service, prisma } = setup();
      await expect(service.removeLink("env2", "user:u1", "r-hosts")).rejects.toBeInstanceOf(NotFoundException);
      expect(prisma.infraRelationship.delete).not.toHaveBeenCalled();
    });
  });

  describe("where devices are put", () => {
    it("keeps the places given, merged with what was there, rounded to whole numbers", async () => {
      const { service, layouts } = setup();
      await service.placeDevices("env1", "user:u1", { gw: { x: 10.4, y: -20.6 } });
      const result = await service.placeDevices("env1", "user:u2", { sw: { x: 300, y: 0 } });

      expect(result).toEqual({ positions: { gw: { x: 10, y: -21 }, sw: { x: 300, y: 0 } } });
      expect(layouts.get("env1")).toMatchObject({ updatedBy: "user:u2", positions: { gw: { x: 10, y: -21 }, sw: { x: 300, y: 0 } } });
    });

    it("gives a device back to the automatic layout when its place is null", async () => {
      const { service } = setup();
      await service.placeDevices("env1", "user:u1", { gw: { x: 1, y: 2 }, sw: { x: 3, y: 4 } });
      expect(await service.placeDevices("env1", "user:u1", { gw: null })).toEqual({ positions: { sw: { x: 3, y: 4 } } });
    });

    it("refuses a device that is not in this environment, and keeps nothing from that request", async () => {
      const { service, layouts } = setup();
      await expect(service.placeDevices("env1", "user:u1", { gw: { x: 1, y: 2 }, elsewhere: { x: 3, y: 4 } })).rejects.toThrow(new NotFoundException("Device not found"));
      expect(layouts.has("env1")).toBe(false);
    });

    it.each([
      ["nothing at all", {}],
      ["a list", [{ x: 1, y: 2 }]],
      ["text", "gw=1,2"],
      ["a place with no y", { gw: { x: 1 } }],
      ["a place that is not a number", { gw: { x: "1", y: 2 } }],
      ["a place that is not finite", { gw: { x: Number.POSITIVE_INFINITY, y: 0 } }],
      ["a place off the edge of the map", { gw: { x: MAX_COORDINATE + 1, y: 0 } }],
    ])("refuses %s", async (_what, body) => {
      const { service, layouts } = setup();
      await expect(service.placeDevices("env1", "user:u1", body)).rejects.toBeInstanceOf(BadRequestException);
      expect(layouts.has("env1")).toBe(false);
    });

    it("is not written to the audit log: moving a card changes the picture, not the network", async () => {
      const { service, auditLog } = setup();
      await service.placeDevices("env1", "user:u1", { gw: { x: 1, y: 2 } });
      expect(auditLog.record).not.toHaveBeenCalled();
    });

    it("forgets every place on reset, and says so in the audit log only when there was something to forget", async () => {
      const { service, layouts, auditLog } = setup();
      await service.resetLayout("env1", "user:u1");
      expect(auditLog.record).not.toHaveBeenCalled();

      await service.placeDevices("env1", "user:u1", { gw: { x: 1, y: 2 } });
      await service.resetLayout("env1", "user:u1");
      expect(layouts.has("env1")).toBe(false);
      expect(auditLog.record).toHaveBeenCalledWith(expect.objectContaining({ action: "topology.layout.reset", actor: "user:u1", targetId: "env1" }));
    });
  });
});
