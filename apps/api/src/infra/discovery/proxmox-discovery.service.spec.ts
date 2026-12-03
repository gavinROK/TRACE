import { BadRequestException, NotFoundException } from "@nestjs/common";
import type { DiscoveredAsset } from "../connectors/connector.types";
import { ProxmoxDiscoveryService } from "./proxmox-discovery.service";

type Row = Record<string, unknown> & { id: string; name: string; ipAddresses: string[]; macAddresses: string[]; confirmedFields: string[]; managementProtocols: string[] };

/** An in-memory inventory: enough of Prisma for the service to be judged by what it leaves behind. */
function build(guests: DiscoveredAsset[], seed: Partial<Row>[] = []) {
  const row = (over: Partial<Row>): Row => ({ id: `d${Math.random()}`, environmentId: "env1", name: "device", category: "UNKNOWN", ipAddresses: [], macAddresses: [], confirmedFields: [], managementProtocols: [], notes: null, providerRef: null, parentDeviceId: null, ...over }) as Row;
  const devices: Row[] = [row({ id: "hv1", name: "beelink", category: "PHYSICAL_SERVER", ipAddresses: ["192.168.0.2"], managementProtocols: ["PROXMOX_API"] }), ...seed.map(row)];
  const enrolled = new Set<string>(); // device ids that carry a credential or an access route
  const matches = (device: Row, where: Record<string, unknown>): boolean =>
    Object.entries(where).every(([key, condition]) => {
      if (key === "NOT") return !matches(device, condition as Record<string, unknown>);
      if (condition && typeof condition === "object" && "hasSome" in condition) return (condition.hasSome as string[]).some((value) => (device[key] as string[]).includes(value));
      return device[key] === condition;
    });
  let created = 0;
  const prisma = {
    infraDevice: {
      findFirst: jest.fn(async ({ where }: { where: Record<string, unknown> }) => devices.find((device) => matches(device, where)) ?? null),
      findUnique: jest.fn(async ({ where }: { where: { environmentId_name: { name: string } } }) => devices.find((device) => device.name === where.environmentId_name.name) ?? null),
      findMany: jest.fn(async ({ where, take }: { where: Record<string, unknown>; take?: number }) => devices.filter((device) => matches(device, where)).slice(0, take ?? 100)),
      update: jest.fn(async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const { parentDevice, ...rest } = data as { parentDevice?: { connect: { id: string } } };
        return Object.assign(devices.find((device) => device.id === where.id) as Row, rest, parentDevice ? { parentDeviceId: parentDevice.connect.id } : {});
      }),
      create: jest.fn(async ({ data }: { data: Partial<Row> }) => {
        const device = row({ ...data, id: `new${++created}` });
        devices.push(device);
        return device;
      }),
    },
    infraCredential: { count: jest.fn(async ({ where }: { where: { deviceId: string } }) => (enrolled.has(where.deviceId) ? 1 : 0)) },
    infraAccessRoute: { count: jest.fn(async ({ where }: { where: { deviceId: string } }) => (enrolled.has(where.deviceId) ? 1 : 0)) },
    infraRelationship: { upsert: jest.fn(async () => undefined) },
  };
  const connectorRegistry = { require: jest.fn(() => ({ discover: jest.fn(async () => [{ name: "beelink", host: "192.168.0.2", category: "PHYSICAL_SERVER", metadata: { node: "beelink" } }, ...guests]) })) };
  const credentialsService = { getDecryptedForDevice: jest.fn(async (): Promise<unknown> => ({ protocol: "PROXMOX_API", payload: {} })) };
  const auditLog = { record: jest.fn(async (_entry: { action: string; detail?: unknown }) => undefined) };
  const identity = { note: jest.fn(async (_environmentId: string, _deviceId: string, _observations: { kind: string; value: string }[], _replacing: string[]) => undefined) };
  const service = new ProxmoxDiscoveryService(prisma as never, connectorRegistry as never, credentialsService as never, auditLog as never, identity as never);
  const named = (name: string) => devices.find((device) => device.name === name);
  return { service, devices, named, prisma, credentialsService, auditLog, identity, enroll: (id: string) => enrolled.add(id) };
}
const vm = (name: string, vmid: number, over: Partial<DiscoveredAsset> = {}): DiscoveredAsset => ({ name, host: "192.168.0.2", category: "VIRTUAL_MACHINE", metadata: { node: "beelink", vmid, status: "running", parentHost: "beelink" }, ...over });
const ct = (name: string, vmid: number, over: Partial<DiscoveredAsset> = {}): DiscoveredAsset => ({ ...vm(name, vmid, over), category: "CONTAINER" });

describe("ProxmoxDiscoveryService", () => {
  it("throws NotFoundException for a hypervisor device outside the environment", async () => {
    const t = build([]);
    await expect(t.service.discoverFromHypervisor("env1", "user:u1", "missing")).rejects.toThrow(NotFoundException);
  });

  it("throws when the hypervisor has no credential enrolled", async () => {
    const t = build([]);
    t.credentialsService.getDecryptedForDevice.mockResolvedValue(undefined);
    await expect(t.service.discoverFromHypervisor("env1", "user:u1", "hv1")).rejects.toThrow(BadRequestException);
  });

  it("lists guests as devices under the hypervisor, keeps what the hypervisor calls each, and records what it said as evidence", async () => {
    const t = build([vm("ubuntu-server", 101, { macAddresses: ["bc:24:11:6f:1a:2b"], reportedAddresses: ["192.168.0.60"] }), ct("pihole", 201, { macAddresses: ["BC:24:11:0A:0B:0C"], configuredAddresses: ["192.168.0.53"] })]);

    const result = await t.service.discoverFromHypervisor("env1", "user:u1", "hv1");

    expect(result).toEqual({ created: 2, updated: 0, totalDiscovered: 2, recognized: 0, possibleDuplicates: [] });
    expect(t.named("ubuntu-server")).toMatchObject({ category: "VIRTUAL_MACHINE", parentDeviceId: "hv1", ipAddresses: ["192.168.0.60"], providerRef: { node: "beelink", vmid: 101 }, notes: null, discoverySource: "discovery:proxmox" });
    expect(t.named("pihole")).toMatchObject({ category: "CONTAINER", ipAddresses: ["192.168.0.53"], providerRef: { vmid: 201 } });
    // The hypervisor itself: it answered the Proxmox API as a node.
    expect(t.identity.note).toHaveBeenCalledWith("env1", "hv1", [expect.objectContaining({ source: "proxmox", kind: "node", value: "beelink" })], ["proxmox"]);
    // Each guest: what kind it is, and the hardware address its configuration assigns (normalized).
    const forVm = t.identity.note.mock.calls.find((call) => call[1] === t.named("ubuntu-server")?.id)?.[2] ?? [];
    expect(forVm).toEqual(expect.arrayContaining([expect.objectContaining({ kind: "guest", value: "qemu" }), expect.objectContaining({ kind: "hardware-address", value: "BC:24:11:6F:1A:2B" }), expect.objectContaining({ kind: "reported-address", value: "192.168.0.60" })]));
    expect(t.prisma.infraRelationship.upsert).toHaveBeenCalledTimes(2);
  });

  it("a second run updates in place — and never touches a person's note or a name or category they set", async () => {
    const t = build([vm("ubuntu-server", 101)], [{ id: "known", name: "ubuntu-server", category: "NAS", notes: "the file server; ask before rebooting", confirmedFields: ["category"], ipAddresses: ["192.168.0.60"] }]);

    const result = await t.service.discoverFromHypervisor("env1", "user:u1", "hv1");

    expect(result).toMatchObject({ created: 0, updated: 1, recognized: 0 });
    expect(t.named("ubuntu-server")).toMatchObject({ id: "known", category: "NAS", notes: "the file server; ask before rebooting", providerRef: { vmid: 101 }, parentDeviceId: "hv1", ipAddresses: ["192.168.0.60"] });
    expect(t.prisma.infraDevice.create).not.toHaveBeenCalled();
  });

  it("recognizes a guest as a device it already has by the hardware address its configuration assigns — no duplicate", async () => {
    const t = build([vm("truenas", 105, { macAddresses: ["BC:24:11:AA:BB:CC"] })], [{ id: "scanned", name: "192.168.0.50", ipAddresses: ["192.168.0.50"], macAddresses: ["BC:24:11:AA:BB:CC"] }]);

    const result = await t.service.discoverFromHypervisor("env1", "user:u1", "hv1");

    expect(result).toMatchObject({ created: 0, updated: 1, recognized: 1 });
    expect(t.devices).toHaveLength(2);
    // It was still named after its address, and nobody had named it: it takes the name its hypervisor gives it.
    expect(t.named("truenas")).toMatchObject({ id: "scanned", ipAddresses: ["192.168.0.50"], parentDeviceId: "hv1", providerRef: { vmid: 105 } });
    expect(t.auditLog.record.mock.calls.map((call) => call[0])).toContainEqual(expect.objectContaining({ action: "device.recognized", detail: expect.objectContaining({ by: "hardware-address", previousName: "192.168.0.50" }) }));
  });

  it("a recognized device keeps the name a person gave it", async () => {
    const t = build([vm("truenas", 105, { macAddresses: ["BC:24:11:AA:BB:CC"] })], [{ id: "mine", name: "vault", macAddresses: ["bc:24:11:aa:bb:cc"], confirmedFields: ["name"] }]);

    await t.service.discoverFromHypervisor("env1", "user:u1", "hv1");

    expect(t.named("vault")).toMatchObject({ id: "mine", providerRef: { vmid: 105 } });
    expect(t.named("truenas")).toBeUndefined();
  });

  it("an address the guest merely reports joins it to a bare imported address — but never to a device that carries access", async () => {
    const guests = [vm("ai01", 110, { reportedAddresses: ["192.168.0.90"] })];

    const bare = build(guests, [{ id: "imported", name: "192.168.0.90", ipAddresses: ["192.168.0.90"] }]);
    await expect(bare.service.discoverFromHypervisor("env1", "user:u1", "hv1")).resolves.toMatchObject({ created: 0, recognized: 1, possibleDuplicates: [] });
    expect(bare.named("ai01")).toMatchObject({ id: "imported" });

    const enrolled = build(guests, [{ id: "enrolled", name: "gpu-box", ipAddresses: ["192.168.0.90"], managementProtocols: ["SSH"] }]);
    enrolled.enroll("enrolled");
    const result = await enrolled.service.discoverFromHypervisor("env1", "user:u1", "hv1");
    expect(result).toMatchObject({ created: 1, recognized: 0 });
    expect(result.possibleDuplicates).toEqual([expect.objectContaining({ guest: "ai01", device: "gpu-box", because: expect.stringContaining("192.168.0.90") })]);
    expect(enrolled.named("gpu-box")).toMatchObject({ providerRef: null, parentDeviceId: null }); // untouched
    expect(enrolled.named("ai01")).toMatchObject({ ipAddresses: [] }); // and the new row does not claim an address another device holds
  });

  it("an address set in the hypervisor's own configuration is the administrator's word: it joins even an enrolled device", async () => {
    const t = build([ct("pihole", 201, { configuredAddresses: ["192.168.0.53"] })], [{ id: "enrolled", name: "dns", ipAddresses: ["192.168.0.53"], managementProtocols: ["SSH"], confirmedFields: ["name"] }]);
    t.enroll("enrolled");

    await expect(t.service.discoverFromHypervisor("env1", "user:u1", "hv1")).resolves.toMatchObject({ created: 0, recognized: 1 });
    expect(t.named("dns")).toMatchObject({ id: "enrolled", providerRef: { vmid: 201 } });
  });

  it("does not guess when a hardware address matches more than one device, and never takes the hypervisor for its own guest", async () => {
    const t = build(
      [vm("twin", 120, { macAddresses: ["BC:24:11:00:00:01"] }), vm("nested", 121, { reportedAddresses: ["192.168.0.2"] })],
      [{ id: "a", name: "a", macAddresses: ["BC:24:11:00:00:01"] }, { id: "b", name: "b", macAddresses: ["BC:24:11:00:00:01"] }],
    );

    const result = await t.service.discoverFromHypervisor("env1", "user:u1", "hv1");

    expect(result).toMatchObject({ created: 2, recognized: 0 });
    expect(t.named("beelink")).toMatchObject({ providerRef: null });
    expect(t.named("nested")).toMatchObject({ ipAddresses: [] });
  });

  it("puts the address on the hypervisor's own network first", async () => {
    const t = build([vm("docker-host", 130, { reportedAddresses: ["10.8.0.2", "192.168.0.80"] })]);
    await t.service.discoverFromHypervisor("env1", "user:u1", "hv1");
    expect(t.named("docker-host")?.ipAddresses).toEqual(["192.168.0.80", "10.8.0.2"]);
  });
});
