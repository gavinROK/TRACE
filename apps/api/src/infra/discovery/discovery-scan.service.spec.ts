import { BadRequestException, ForbiddenException } from "@nestjs/common";
import { classify } from "../identity/classifier";
import type { Observation } from "../identity/observation";
import { DiscoveryScanService } from "./discovery-scan.service";

describe("DiscoveryScanService", () => {
  const prisma = { infraDevice: { findMany: jest.fn(), findFirst: jest.fn(), update: jest.fn(), findUniqueOrThrow: jest.fn() } };
  const networkDiscovery = {
    listLocalInterfaces: jest.fn(),
    getDefaultGateway: jest.fn(),
    listArpNeighbors: jest.fn(),
    runNmapPingSweep: jest.fn(),
    tcpSweep: jest.fn(),
    probeTcpPort: jest.fn(),
  };
  const devicesService = { update: jest.fn(), create: jest.fn() };
  const auditLog = { record: jest.fn() };
  /** What each address "says" when looked at, per test; classified by the real rules. */
  let wire: Record<string, Observation[]> = {};
  const identity = {
    lookAt: jest.fn(async (ip: string, context: Observation[] = []) => {
      const observations = [...context, ...(wire[ip] ?? [])];
      return { observations, classification: classify(observations) };
    }),
    match: jest.fn(async (): Promise<unknown> => undefined),
    identify: jest.fn(async () => ({})),
    moveTo: jest.fn(async () => undefined),
    neighborsSeenByEnrolled: jest.fn(async (): Promise<Map<string, { mac: string; via: string }>> => new Map()),
  };
  const service = new DiscoveryScanService(prisma as never, networkDiscovery as never, devicesService as never, auditLog as never, identity as never);

  beforeEach(() => {
    jest.clearAllMocks();
    delete process.env.TRACE_DISCOVERY_SCOPES;
    networkDiscovery.tcpSweep.mockResolvedValue([]);
    wire = {};
    prisma.infraDevice.findUniqueOrThrow.mockImplementation(async ({ where }: { where: { id: string } }) => ({ id: where.id, name: "identified" }));
  });
  afterAll(() => {
    delete process.env.TRACE_DISCOVERY_SCOPES;
  });

  describe("detectLocalNetwork", () => {
    it("picks the first non-internal IPv4 interface and the default gateway", async () => {
      networkDiscovery.listLocalInterfaces.mockReturnValue([
        { name: "lo0", address: "127.0.0.1", family: "IPv4", internal: true, mac: "00:00:00:00:00:00", cidr: "127.0.0.1/8" },
        { name: "en0", address: "192.168.0.126", family: "IPv4", internal: false, mac: "aa:bb:cc:dd:ee:ff", cidr: "192.168.0.126/24" },
      ]);
      networkDiscovery.getDefaultGateway.mockResolvedValue("192.168.0.1");

      const result = await service.detectLocalNetwork();

      expect(result).toEqual({
        interfaceName: "en0",
        localAddress: "192.168.0.126",
        subnetCidr: "192.168.0.126/24",
        gateway: "192.168.0.1",
        scopes: ["192.168.0.126/24"],
        scopeSource: "local-interface",
      });
    });
  });

  describe("scanSubnet", () => {
    beforeEach(() => {
      networkDiscovery.listLocalInterfaces.mockReturnValue([
        { name: "en0", address: "192.168.0.126", family: "IPv4", internal: false, mac: "aa:bb:cc:dd:ee:ff", cidr: "192.168.0.126/24" },
      ]);
      networkDiscovery.getDefaultGateway.mockResolvedValue("192.168.0.1");
      prisma.infraDevice.findMany.mockResolvedValue([]);
    });

    it("throws when no subnet can be determined and none was provided", async () => {
      networkDiscovery.listLocalInterfaces.mockReturnValue([]);
      networkDiscovery.getDefaultGateway.mockResolvedValue(undefined);

      await expect(service.scanSubnet("env1")).rejects.toThrow(BadRequestException);
    });

    it("labels the default gateway a ROUTER candidate", async () => {
      networkDiscovery.listArpNeighbors.mockResolvedValue([{ ip: "192.168.0.1", mac: "11:22:33:44:55:66" }]);
      networkDiscovery.runNmapPingSweep.mockRejectedValue(new Error("nmap not installed"));

      const result = await service.scanSubnet("env1");

      expect(result.candidates).toEqual([
        expect.objectContaining({ ip: "192.168.0.1", isGateway: true, suggestedCategory: "ROUTER" }),
      ]);
      expect(result.usedNmap).toBe(false);
    });

    it("a hardware address names who made the interface — it does not make the device a switch", async () => {
      networkDiscovery.listArpNeighbors.mockResolvedValue([{ ip: "192.168.0.5", mac: "A0:40:A0:11:22:33" }]);
      networkDiscovery.runNmapPingSweep.mockRejectedValue(new Error("nmap not installed"));

      const result = await service.scanSubnet("env1");

      expect(result.candidates[0]).toMatchObject({ suggestedCategory: "UNKNOWN", suggestedName: "192.168.0.5", identity: { category: "UNKNOWN", manufacturer: { confidence: 40 } } });
      expect(result.candidates[0].vendorGuess).toMatch(/netgear/i);
    });

    it("names each host by what it turned out to be: its own name first, then what it is, then its address — never the same name twice", async () => {
      networkDiscovery.listArpNeighbors.mockResolvedValue([]);
      networkDiscovery.runNmapPingSweep.mockResolvedValue(["192.168.0.20", "192.168.0.21", "192.168.0.22", "192.168.0.23"]);
      prisma.infraDevice.findMany.mockResolvedValue([{ id: "d9", name: "Synology NAS", ipAddresses: ["192.168.0.99"] }]);
      wire = {
        "192.168.0.20": [{ source: "http", kind: "title", value: "Synology DiskStation" }, { source: "mdns", kind: "hostname", value: "vault.local" }],
        "192.168.0.21": [{ source: "http", kind: "title", value: "Synology DiskStation" }],
        "192.168.0.22": [{ source: "http", kind: "title", value: "pve - Proxmox Virtual Environment" }],
      };

      const result = await service.scanSubnet("env1");

      expect(result.candidates.map((c) => [c.ip, c.suggestedName, c.suggestedCategory, c.identity?.confidenceLabel])).toEqual([
        ["192.168.0.20", "vault", "NAS", "high"],
        ["192.168.0.21", "Synology NAS (21)", "NAS", "high"], // "Synology NAS" is already a device's name
        ["192.168.0.22", "Proxmox VE", "HYPERVISOR", "high"],
        ["192.168.0.23", "192.168.0.23", "UNKNOWN", "unknown"],
      ]);
      expect(identity.identify).not.toHaveBeenCalled(); // a scan stores nothing
    });

    it("learns hardware addresses it could not see itself from the devices it signs in to — and says who saw each", async () => {
      // As inside a container: hosts answer, but there is no neighbour table to read.
      networkDiscovery.listArpNeighbors.mockResolvedValue([]);
      networkDiscovery.runNmapPingSweep.mockRejectedValue(new Error("nmap not installed"));
      networkDiscovery.tcpSweep.mockResolvedValue(["192.168.0.20", "192.168.0.21"]);
      identity.neighborsSeenByEnrolled.mockResolvedValueOnce(new Map([["192.168.0.20", { mac: "00:11:32:AA:BB:CC", via: "pve01" }], ["10.9.9.9", { mac: "DE:AD:BE:EF:00:01", via: "pve01" }]]));

      const result = await service.scanSubnet("env1", undefined, "user:1");

      expect(identity.neighborsSeenByEnrolled).toHaveBeenCalledWith("env1", "user:1");
      expect(result.candidates.map((c) => [c.ip, c.mac, c.macSeenBy])).toEqual([["192.168.0.20", "00:11:32:AA:BB:CC", "pve01"], ["192.168.0.21", undefined, undefined]]); // nothing outside the scan is added
      expect(result.candidates[0].vendorGuess).toMatch(/synology/i);
      expect(identity.lookAt).toHaveBeenCalledWith("192.168.0.20", [{ source: "arp", kind: "hardware-address", value: "00:11:32:AA:BB:CC", detail: "seen by pve01" }]);
    });

    it("does not ask anyone when it saw every hardware address itself", async () => {
      networkDiscovery.listArpNeighbors.mockResolvedValue([{ ip: "192.168.0.5", mac: "A0:40:A0:11:22:33" }]);
      networkDiscovery.runNmapPingSweep.mockRejectedValue(new Error("nmap not installed"));

      await service.scanSubnet("env1");

      expect(identity.neighborsSeenByEnrolled).not.toHaveBeenCalled();
    });

    it("recognizes a device it already has at a new address, and one host that cannot be identified does not cost the scan its result", async () => {
      networkDiscovery.listArpNeighbors.mockResolvedValue([]);
      networkDiscovery.runNmapPingSweep.mockResolvedValue(["192.168.0.30", "192.168.0.31"]);
      identity.match.mockResolvedValueOnce({ deviceId: "d1", name: "vault", by: "its hardware address", strength: "strong", previousAddress: "192.168.0.20" });
      identity.lookAt.mockImplementationOnce(async () => ({ observations: [], classification: classify([]) })).mockRejectedValueOnce(new Error("probe exploded"));

      const result = await service.scanSubnet("env1");

      expect(result.candidates.map((c) => c.ip)).toEqual(["192.168.0.30", "192.168.0.31"]);
      expect(result.candidates.find((c) => c.recognized)?.recognized).toMatchObject({ deviceId: "d1", previousAddress: "192.168.0.20" });
    });

    it("flags a candidate already in inventory instead of treating it as new", async () => {
      prisma.infraDevice.findMany.mockResolvedValue([{ id: "d1", name: "beelink", ipAddresses: ["192.168.0.90"] }]);
      networkDiscovery.listArpNeighbors.mockResolvedValue([{ ip: "192.168.0.90", mac: "bc:24:11:aa:bb:cc" }]);
      networkDiscovery.runNmapPingSweep.mockRejectedValue(new Error("nmap not installed"));

      const result = await service.scanSubnet("env1");

      expect(result.candidates[0]).toMatchObject({ alreadyKnown: true, existingDeviceId: "d1", existingDeviceName: "beelink" });
    });

    it("merges nmap-only hosts in without duplicating ones already seen via ARP", async () => {
      networkDiscovery.listArpNeighbors.mockResolvedValue([{ ip: "192.168.0.1", mac: "11:22:33:44:55:66" }]);
      networkDiscovery.runNmapPingSweep.mockResolvedValue(["192.168.0.1", "192.168.0.50"]);

      const result = await service.scanSubnet("env1");

      expect(result.usedNmap).toBe(true);
      expect(result.candidates.map((c) => c.ip).sort()).toEqual(["192.168.0.1", "192.168.0.50"]);
    });
  });

  describe("authorized scopes", () => {
    const onDockerBridge = [{ name: "eth0", address: "172.18.0.4", family: "IPv4", internal: false, mac: "02:42:ac:12:00:04", cidr: "172.18.0.4/16" }];
    beforeEach(() => {
      networkDiscovery.listLocalInterfaces.mockReturnValue(onDockerBridge);
      networkDiscovery.getDefaultGateway.mockResolvedValue("172.18.0.1");
      networkDiscovery.listArpNeighbors.mockResolvedValue([]);
      networkDiscovery.runNmapPingSweep.mockRejectedValue(new BadRequestException("nmap is not installed"));
      prisma.infraDevice.findMany.mockResolvedValue([]);
    });

    it("a configured scope replaces the machine's own network — a container's bridge is never proposed or allowed", async () => {
      process.env.TRACE_DISCOVERY_SCOPES = "192.168.0.0/24, 10.20.0.0/22";

      const local = await service.detectLocalNetwork();

      expect(local).toMatchObject({ subnetCidr: "192.168.0.0/24", scopes: ["192.168.0.0/24", "10.20.0.0/22"], scopeSource: "configured", localAddress: "172.18.0.4" });
      await expect(service.assertAuthorizedTarget("192.168.0.10")).resolves.toBeUndefined();
      await expect(service.assertAuthorizedTarget("10.20.3.9")).resolves.toBeUndefined();
      await expect(service.assertAuthorizedTarget("172.18.0.2")).rejects.toThrow(ForbiddenException); // a sibling container
      await expect(service.scanSubnet("env1", "172.18.0.0/24")).rejects.toThrow(ForbiddenException);
    });

    it("configured but empty authorizes nothing, and says how to fix it", async () => {
      process.env.TRACE_DISCOVERY_SCOPES = "";

      expect(await service.detectLocalNetwork()).toMatchObject({ subnetCidr: null, scopes: [], scopeSource: "none" });
      await expect(service.scanSubnet("env1")).rejects.toThrow(/TRACE_DISCOVERY_SCOPES/);
      await expect(service.scanSubnet("env1", "192.168.0.0/24")).rejects.toThrow(ForbiddenException);
      await expect(service.assertAuthorizedTarget("192.168.0.1")).rejects.toThrow(ForbiddenException);
    });

    it("a malformed entry authorizes nothing — it is never read as something wider", async () => {
      process.env.TRACE_DISCOVERY_SCOPES = "0.0.0.0/0x, 192.168.0.0/33, everything, 192.168.5.0/24";

      expect(service.authorizedScopes()).toEqual({ scopes: ["192.168.5.0/24"], source: "configured" });
      await expect(service.assertAuthorizedTarget("8.8.8.8")).rejects.toThrow(ForbiddenException);
    });

    it("a caller chooses a part of an authorized network, never another network", async () => {
      process.env.TRACE_DISCOVERY_SCOPES = "192.168.0.0/24";

      await expect(service.scanSubnet("env1", "192.168.0.128/25")).resolves.toMatchObject({ subnetCidr: "192.168.0.128/25" });
      for (const outside of ["192.168.1.0/24", "192.168.0.0/23", "0.0.0.0/0", "8.8.8.0/24", "192.168.0.0/16"]) {
        await expect(service.scanSubnet("env1", outside)).rejects.toThrow(ForbiddenException);
      }
      await expect(service.scanSubnet("env1", "192.168.0.0/24; rm -rf /")).rejects.toThrow(BadRequestException);
      expect(networkDiscovery.runNmapPingSweep).toHaveBeenCalledTimes(1);
      expect(networkDiscovery.tcpSweep).toHaveBeenCalledTimes(1);
    });

    it("one scan covers at most a /22, even inside a large authorized network", async () => {
      process.env.TRACE_DISCOVERY_SCOPES = "10.0.0.0/8";

      await expect(service.scanSubnet("env1", "10.0.0.0/16")).rejects.toThrow(/at most 1024/);
      await expect(service.scanSubnet("env1", "10.1.4.0/22")).resolves.toMatchObject({ sweep: "tcp" });
    });

    it("without nmap it asks each address over TCP, and keeps neighbours of other networks out of the result", async () => {
      process.env.TRACE_DISCOVERY_SCOPES = "192.168.0.0/24";
      networkDiscovery.tcpSweep.mockResolvedValue(["192.168.0.10", "192.168.0.20"]);
      networkDiscovery.listArpNeighbors.mockResolvedValue([{ ip: "172.18.0.2", mac: "02:42:ac:12:00:02" }, { ip: "192.168.0.10", mac: "aa:bb:cc:00:00:10" }]);

      const result = await service.scanSubnet("env1");

      expect(networkDiscovery.tcpSweep).toHaveBeenCalledWith("192.168.0.0/24");
      expect(result).toMatchObject({ usedNmap: false, sweep: "tcp" });
      expect(result.candidates.map((c) => [c.ip, c.mac])).toEqual([["192.168.0.10", "aa:bb:cc:00:00:10"], ["192.168.0.20", undefined]]);
    });
  });

  describe("importCandidate", () => {
    it("creates a new device and tags its discoverySource", async () => {
      prisma.infraDevice.findFirst.mockResolvedValue(null);
      devicesService.create.mockResolvedValue({ id: "new1", name: "Router" });
      prisma.infraDevice.update.mockResolvedValue({ id: "new1", name: "Router", discoverySource: "discovery:scan" });

      const result = await service.importCandidate("env1", "user:u1", {
        ip: "192.168.0.1",
        mac: "11:22:33:44:55:66",
        name: "Router",
        category: "ROUTER" as never,
      });

      expect(result.action).toBe("created");
      expect(devicesService.create).toHaveBeenCalledWith("env1", expect.objectContaining({ name: "Router", ipAddresses: ["192.168.0.1"] }));
      expect(prisma.infraDevice.update).toHaveBeenCalledWith({ where: { id: "new1" }, data: { discoverySource: "discovery:scan" } });
    });

    it("looks at the host itself on import and keeps what it saw — what the client says a host is, is not evidence", async () => {
      prisma.infraDevice.findFirst.mockResolvedValue(null);
      devicesService.create.mockResolvedValue({ id: "new1", name: "x" });
      prisma.infraDevice.update.mockResolvedValue({ id: "new1" });

      await service.importCandidate("env1", "user:u1", { ip: "192.168.0.20", name: "x", category: "NAS" as never });

      expect(identity.lookAt).toHaveBeenCalledWith("192.168.0.20", []);
      expect(identity.identify).toHaveBeenCalledWith("env1", "new1", "user:u1", []);
    });

    it("a device TRACE already has, recognized at a new address by an identifier of its own, is moved — not duplicated; a name alone is not enough", async () => {
      prisma.infraDevice.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce({ id: "d1", macAddresses: ["00:11:32:AA:BB:CC"] });
      identity.match.mockResolvedValueOnce({ deviceId: "d1", name: "vault", by: "its hardware address", strength: "strong", previousAddress: "192.168.0.20" });
      devicesService.update.mockResolvedValue({ id: "d1" });

      const moved = await service.importCandidate("env1", "user:u1", { ip: "192.168.0.77", name: "x", category: "NAS" as never });

      expect(moved.action).toBe("merged");
      expect(identity.moveTo).toHaveBeenCalledWith("env1", "d1", "192.168.0.77", "user:u1", "its hardware address");
      expect(devicesService.create).not.toHaveBeenCalled();

      prisma.infraDevice.findFirst.mockResolvedValue(null);
      identity.match.mockResolvedValueOnce({ deviceId: "d1", name: "vault", by: "the name it announces (vault.local)", strength: "likely" });
      devicesService.create.mockResolvedValue({ id: "new2" });
      prisma.infraDevice.update.mockResolvedValue({ id: "new2" });
      const separate = await service.importCandidate("env1", "user:u1", { ip: "192.168.0.78", name: "y", category: "NAS" as never });
      expect(separate.action).toBe("created");
      expect(identity.moveTo).toHaveBeenCalledTimes(1);
    });

    it("merges into an existing device matched by IP instead of creating a duplicate", async () => {
      prisma.infraDevice.findFirst.mockResolvedValue({ id: "existing1", macAddresses: [] });
      devicesService.update.mockResolvedValue({ id: "existing1", macAddresses: ["11:22:33:44:55:66"] });

      const result = await service.importCandidate("env1", "user:u1", {
        ip: "192.168.0.1",
        mac: "11:22:33:44:55:66",
        name: "Router",
        category: "ROUTER" as never,
      });

      expect(result.action).toBe("merged");
      expect(devicesService.create).not.toHaveBeenCalled();
      expect(devicesService.update).toHaveBeenCalledWith("env1", "existing1", "user:u1", { macAddresses: ["11:22:33:44:55:66"] });
    });
  });

  describe("assertAuthorizedTarget", () => {
    beforeEach(() => {
      networkDiscovery.listLocalInterfaces.mockReturnValue([
        { name: "en0", address: "192.168.0.126", family: "IPv4", internal: false, mac: "aa:bb:cc:dd:ee:ff", cidr: "192.168.0.126/24" },
      ]);
      networkDiscovery.getDefaultGateway.mockResolvedValue("192.168.0.1");
    });

    it("allows an IP within TRACE's own detected subnet", async () => {
      await expect(service.assertAuthorizedTarget("192.168.0.1")).resolves.toBeUndefined();
    });

    it("refuses an IP outside TRACE's own detected subnet", async () => {
      await expect(service.assertAuthorizedTarget("10.0.0.1")).rejects.toThrow(ForbiddenException);
    });

    it("names the authorized networks in the refusal", async () => {
      await expect(service.assertAuthorizedTarget("10.0.0.1")).rejects.toThrow(/192\.168\.0\.126\/24/);
    });

    it("refuses everything when no local subnet could be detected at all", async () => {
      networkDiscovery.listLocalInterfaces.mockReturnValue([]);
      networkDiscovery.getDefaultGateway.mockResolvedValue(undefined);

      await expect(service.assertAuthorizedTarget("192.168.0.1")).rejects.toThrow(ForbiddenException);
    });
  });

  describe("probeManagementPorts", () => {
    it("probes the curated port list and reports a protocol hint per port", async () => {
      networkDiscovery.probeTcpPort.mockImplementation(async (_ip: string, port: number) => port === 22);

      const result = await service.probeManagementPorts("192.168.0.1");

      expect(result).toEqual(
        expect.arrayContaining([
          { port: 22, open: true, protocolHint: "SSH" },
          { port: 8006, open: false, protocolHint: "PROXMOX_API" },
        ]),
      );
    });

    it("never probes SNMP's port — UDP makes a TCP-connect result meaningless", async () => {
      networkDiscovery.probeTcpPort.mockResolvedValue(false);

      const result = await service.probeManagementPorts("192.168.0.1");

      expect(result.some((r) => r.port === 161)).toBe(false);
    });
  });
});
