import { confirmedBy, DeviceIdentityService, shortName } from "./device-identity.service";
import type { Observation } from "./observation";

/** A small in-memory stand-in for the two tables the service touches. */
function build(deviceOver: Record<string, unknown> = {}) {
  const devices: Record<string, unknown>[] = [
    { id: "d1", environmentId: "env1", name: "192.168.0.20", category: "GENERIC_NETWORK_DEVICE", manufacturer: null, model: null, operatingSystem: null, ipAddresses: ["192.168.0.20"], macAddresses: [], confirmedFields: [], classification: null, identifiedAt: null, ...deviceOver },
  ];
  let evidence: (Observation & { id: string; deviceId: string; environmentId: string; firstSeenAt: Date; lastSeenAt: Date })[] = [];
  let ids = 0;
  const matches = (row: Record<string, unknown>, where: Record<string, unknown>): boolean =>
    Object.entries(where).every(([key, condition]) => {
      if (key === "NOT") return !matches(row, condition as Record<string, unknown>);
      if (condition && typeof condition === "object" && "in" in condition) return (condition.in as unknown[]).includes(row[key]);
      if (condition && typeof condition === "object" && "hasSome" in condition) return (condition.hasSome as string[]).some((value) => (row[key] as string[]).includes(value));
      return row[key] === condition;
    });
  const routes: { deviceId: string; device: { name: string } }[] = [];
  const prisma = {
    infraAccessRoute: { findMany: jest.fn(async ({ take }: { take: number }) => routes.slice(0, take)) },
    infraDevice: {
      findFirst: jest.fn(async ({ where }: { where: Record<string, unknown> }) => devices.find((device) => matches(device, where)) ?? null),
      findUniqueOrThrow: jest.fn(async ({ where }: { where: { id: string } }) => devices.find((device) => device.id === where.id)),
      findMany: jest.fn(async ({ where }: { where: Record<string, unknown> }) => devices.filter((device) => matches(device, where))),
      update: jest.fn(async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => Object.assign(devices.find((device) => device.id === where.id) as object, data)),
    },
    infraDeviceEvidence: {
      findMany: jest.fn(async ({ where, select }: { where: Record<string, unknown>; select?: { device?: unknown } }) => {
        const rows = evidence.filter((row) => matches(row as never, where));
        return select?.device ? rows.map((row) => ({ device: devices.find((device) => device.id === row.deviceId) })) : rows;
      }),
      deleteMany: jest.fn(async ({ where }: { where: { id: { in: string[] } } }) => (evidence = evidence.filter((row) => !where.id.in.includes(row.id)))),
      updateMany: jest.fn(async () => undefined),
      createMany: jest.fn(async ({ data }: { data: (Observation & { deviceId: string; environmentId: string })[] }) => evidence.push(...data.map((row) => ({ ...row, id: `e${++ids}`, firstSeenAt: new Date(), lastSeenAt: new Date() })))),
    },
    $transaction: jest.fn(async (operations: Promise<unknown>[]) => Promise.all(operations)),
  };
  let wire: Observation[] = [];
  const probes = { observe: jest.fn(async () => wire) };
  const diagnostics = { run: jest.fn(async (): Promise<{ output: string }> => ({ output: "" })) };
  const auditLog = { record: jest.fn(async (_entry: { action: string; detail?: unknown }) => undefined) };
  const service = new DeviceIdentityService(prisma as never, probes as never, diagnostics as never, auditLog as never);
  return { service, routes, prisma, devices, device: () => devices[0] as Record<string, unknown> & { ipAddresses: string[]; macAddresses: string[] }, evidence: () => evidence, see: (observations: Observation[]) => (wire = observations), diagnostics, auditLog, probes };
}
const synology: Observation[] = [{ source: "port", kind: "open", value: "5001" }, { source: "http", kind: "title", value: "Synology DiskStation" }, { source: "mdns", kind: "hostname", value: "vault.local" }];

describe("DeviceIdentityService", () => {
  it("keeps what it saw, concludes from it, and lets the device be called what it turned out to be", async () => {
    const t = build();
    t.see(synology);

    const view = await t.service.identify("env1", "d1", "user:1");

    expect(view.classification).toMatchObject({ category: "NAS", label: "Synology NAS" });
    expect(view.evidence.map((row) => `${row.source}/${row.kind}`).sort()).toEqual(["http/title", "mdns/hostname", "port/open"]);
    expect(t.device()).toMatchObject({ category: "NAS", manufacturer: "Synology", operatingSystem: "DSM", name: "vault" }); // it was still named after its address
    expect(t.auditLog.record.mock.calls[0][0]).toMatchObject({ action: "device.identify", detail: { category: "NAS" } });
  });

  it("a person's word stands: confirmed fields are never overwritten — and the conclusion is still shown beside them", async () => {
    const t = build({ name: "my-box", category: "PHYSICAL_SERVER", manufacturer: "Homebuilt", confirmedFields: ["name", "category", "manufacturer"] });
    t.see(synology);

    const view = await t.service.identify("env1", "d1", "user:1");

    expect(t.device()).toMatchObject({ name: "my-box", category: "PHYSICAL_SERVER", manufacturer: "Homebuilt", operatingSystem: "DSM" }); // only what was not confirmed follows
    expect(view.classification?.category).toBe("NAS");
    expect(view.confirmedFields).toEqual(["name", "category", "manufacturer"]);
  });

  it("looking again replaces what was seen from outside — and keeps what the device said when signed in to", async () => {
    const t = build();
    t.see(synology);
    await t.service.identify("env1", "d1", "user:1");
    await t.service.note("env1", "d1", [{ source: "ssh-facts", kind: "os", value: "DSM 7.2" }], ["ssh-facts"]);

    t.see([{ source: "port", kind: "open", value: "22" }]); // the web interface is gone
    await t.service.identify("env1", "d1", "user:1");

    expect(t.evidence().map((row) => `${row.source}/${row.kind}/${row.value}`).sort()).toEqual(["port/open/22", "ssh-facts/os/DSM 7.2"]);
    expect(t.device().operatingSystem).toBe("DSM 7.2");
  });

  it("'unknown' replaces only the old placeholder category — it never erases something more specific", async () => {
    const placeholder = build();
    placeholder.see([]);
    await placeholder.service.identify("env1", "d1", "user:1");
    expect(placeholder.device().category).toBe("UNKNOWN");

    const guest = build({ category: "VIRTUAL_MACHINE" });
    guest.see([]);
    await guest.service.identify("env1", "d1", "user:1");
    expect(guest.device().category).toBe("VIRTUAL_MACHINE");
  });

  it("a guess from a hardware address is shown with its caveat, not written down as the manufacturer", async () => {
    const t = build({ macAddresses: ["00:11:32:aa:bb:cc"] });
    t.see([]);

    const view = await t.service.identify("env1", "d1", "user:1");

    expect(t.device().manufacturer).toBeNull();
    expect(view.classification?.manufacturer).toMatchObject({ value: "Synology", confidence: 40 });
    expect(t.device().macAddresses).toEqual(["00:11:32:AA:BB:CC"]);
    expect(t.evidence().some((row) => row.source === "oui" && row.value === "Synology")).toBe(true);
  });

  it("asks an enrolled device about itself; what it says overrules the outside view — and a device that cannot be asked stays as it was", async () => {
    const t = build();
    t.see([{ source: "port", kind: "open", value: "22" }, { source: "ssh-banner", kind: "software", value: "OpenSSH_9.6p1", detail: "SSH-2.0-OpenSSH_9.6p1 Ubuntu-3" }]);
    await t.service.identify("env1", "d1", "user:1");
    expect(t.device().category).toBe("SERVER");

    t.diagnostics.run.mockResolvedValue({ output: ['##os', 'PRETTY_NAME="Debian GNU/Linux 12 (bookworm)"', "##virt", "kvm", "##dmi", "QEMU", "Standard PC", "1", "##host", "web-1", "##mac", "bc:24:11:00:00:01", "##product"].join("\n") });
    const { read, view } = await t.service.readFacts("env1", "d1", "user:1");

    expect(read).toBe(true);
    expect(t.diagnostics.run).toHaveBeenCalledWith("env1", "d1", "user:1", "identity_facts");
    expect(view.classification).toMatchObject({ category: "VIRTUAL_MACHINE", confidenceLabel: "high" });
    expect(t.device()).toMatchObject({ category: "VIRTUAL_MACHINE", operatingSystem: "Debian GNU/Linux 12 (bookworm)", manufacturer: "QEMU", name: "web-1" });

    const unreachable = build();
    unreachable.diagnostics.run.mockRejectedValue(new Error("No usable route"));
    await expect(unreachable.service.readFacts("env1", "d1", "user:1")).resolves.toMatchObject({ read: false });
  });

  it("recognizes a known device at a new address by an identifier of its own — strongly by hardware address or UPnP identifier, only 'likely' by a name", async () => {
    const t = build({ macAddresses: ["00:11:32:AA:BB:CC"] });
    t.see([{ source: "ssdp", kind: "udn", value: "uuid:1234" }, { source: "mdns", kind: "hostname", value: "vault.local" }]);
    await t.service.identify("env1", "d1", "user:1");

    await expect(t.service.match("env1", "192.168.0.77", [{ source: "netbios", kind: "hardware-address", value: "00:11:32:aa:bb:cc" }])).resolves.toEqual({ deviceId: "d1", name: "vault", by: "its hardware address", strength: "strong", previousAddress: "192.168.0.20" });
    await expect(t.service.match("env1", "192.168.0.77", [{ source: "ssdp", kind: "udn", value: "uuid:1234" }])).resolves.toMatchObject({ strength: "strong", by: "the identifier in its UPnP description" });
    await expect(t.service.match("env1", "192.168.0.77", [{ source: "mdns", kind: "hostname", value: "vault.local" }])).resolves.toMatchObject({ strength: "likely" });
    // A randomized address identifies nothing; neither does an address nobody has.
    await expect(t.service.match("env1", "192.168.0.77", [{ source: "arp", kind: "hardware-address", value: "da:a1:19:12:34:56" }])).resolves.toBeUndefined();
    await expect(t.service.match("env1", "192.168.0.77", [{ source: "arp", kind: "hardware-address", value: "00:11:32:00:00:01" }])).resolves.toBeUndefined();
    await expect(t.service.match("other-env", "192.168.0.77", [{ source: "netbios", kind: "hardware-address", value: "00:11:32:aa:bb:cc" }])).resolves.toBeUndefined();
  });

  it("learns other devices' hardware addresses from an enrolled device's neighbour table — the way to see them from inside a container", async () => {
    const t = build({ id: "d1", name: "pve01", ipAddresses: ["192.168.0.2"] });
    t.devices.push({ id: "d2", environmentId: "env1", name: "192.168.0.20", category: "UNKNOWN", manufacturer: null, model: null, operatingSystem: null, ipAddresses: ["192.168.0.20"], macAddresses: [], confirmedFields: [], classification: null, identifiedAt: null });
    t.devices.push({ id: "d3", environmentId: "other-env", name: "elsewhere", category: "UNKNOWN", manufacturer: null, model: null, operatingSystem: null, ipAddresses: ["192.168.0.20"], macAddresses: [], confirmedFields: [], classification: null, identifiedAt: null });
    t.diagnostics.run.mockResolvedValue({ output: "192.168.0.20 dev vmbr0 lladdr 00:11:32:aa:bb:cc REACHABLE\n192.168.0.2 dev vmbr0 lladdr aa:aa:aa:aa:aa:aa STALE\n192.168.0.99 dev vmbr0 lladdr 3c:37:86:01:02:03 STALE" });

    await expect(t.service.learnNeighbors("env1", "d1", "user:1")).resolves.toEqual({ read: true, learned: 1 });

    expect(t.diagnostics.run).toHaveBeenCalledWith("env1", "d1", "user:1", "neighbor_table");
    expect(t.devices[1]).toMatchObject({ macAddresses: ["00:11:32:AA:BB:CC"] });
    expect(t.devices[2]).toMatchObject({ macAddresses: [] }); // another environment's device at the same address is not touched
    expect(t.evidence().find((row) => row.deviceId === "d2" && row.source === "arp")).toMatchObject({ value: "00:11:32:AA:BB:CC", detail: "seen by pve01" });
    await expect(t.service.learnNeighbors("env1", "d1", "user:1")).resolves.toEqual({ read: true, learned: 0 }); // nothing new the second time

    t.diagnostics.run.mockRejectedValue(new Error("no route"));
    await expect(t.service.learnNeighbors("env1", "d1", "user:1")).resolves.toEqual({ read: false, learned: 0 });
  });

  it("asks the devices it signs in to what they have seen of their neighbours — a few, only ones that answer, and never fails the caller", async () => {
    const t = build();
    t.routes.push({ deviceId: "pve", device: { name: "pve01" } }, { deviceId: "nas", device: { name: "vault" } }, { deviceId: "down", device: { name: "offline-box" } }, { deviceId: "fourth", device: { name: "never-asked" } });
    t.diagnostics.run.mockImplementation((async (_env: string, deviceId: string) => {
      if (deviceId === "pve") return { output: "192.168.0.20 dev vmbr0 lladdr 00:11:32:aa:bb:cc REACHABLE\n192.168.0.30 dev vmbr0 lladdr 3c:37:86:01:02:03 STALE" };
      if (deviceId === "nas") return { output: "192.168.0.30 dev eth0 lladdr 3c:37:86:01:02:03 REACHABLE\n192.168.0.40 dev eth0 lladdr b8:27:eb:00:00:01 REACHABLE" };
      throw new Error("no route to host");
    }) as never);

    const seen = await t.service.neighborsSeenByEnrolled("env1", "user:1");

    expect(Object.fromEntries(seen)).toEqual({
      "192.168.0.20": { mac: "00:11:32:AA:BB:CC", via: "pve01" },
      "192.168.0.30": { mac: "3C:37:86:01:02:03", via: "pve01" },
      "192.168.0.40": { mac: "B8:27:EB:00:00:01", via: "vault" },
    });
    expect(t.diagnostics.run.mock.calls.map((call) => (call as unknown[])[1])).toEqual(["pve", "nas", "down"]); // three at most
    expect(t.diagnostics.run.mock.calls.every((call) => (call as unknown[])[3] === "neighbor_table")).toBe(true); // the fixed, read-only diagnostic
    // Only routes that last answered, with an identity on record and a credential not withheld, are asked.
    expect(t.prisma.infraAccessRoute.findMany.mock.calls[0][0]).toMatchObject({ where: { environmentId: "env1", protocol: "SSH", lastContactOk: true, credentialWithheldAt: null, NOT: { hostKeyFingerprint: null } } });

    t.prisma.infraAccessRoute.findMany.mockRejectedValueOnce(new Error("database away") as never);
    await expect(t.service.neighborsSeenByEnrolled("env1", "user:1")).resolves.toEqual(new Map());
  });

  it("when a known device moved, the inventory follows it and says how it was recognized", async () => {
    const t = build();

    await t.service.moveTo("env1", "d1", "192.168.0.77", "user:1", "its hardware address");

    expect(t.device().ipAddresses).toEqual(["192.168.0.77", "192.168.0.20"]);
    expect(t.auditLog.record.mock.calls[0][0]).toMatchObject({ action: "device.address-changed", detail: { from: "192.168.0.20", to: "192.168.0.77", recognizedBy: "its hardware address" } });
  });
});

describe("what counts as a person's correction", () => {
  const current = { name: "a", category: "SERVER", manufacturer: null, model: null, operatingSystem: null, confirmedFields: ["model"] } as never;

  it("only a person's change to an identity field is remembered — not a system's, not an unchanged value, not other fields", () => {
    expect(confirmedBy("user:1", current, { name: "b", category: "SERVER" })).toEqual(["model", "name"]);
    expect(confirmedBy("user:1", current, { name: "a" })).toBeUndefined();
    expect(confirmedBy("system:proxmox-discovery", current, { category: "VIRTUAL_MACHINE" })).toBeUndefined();
    expect(confirmedBy("claude-mcp", current, { name: "b" })).toBeUndefined();
    expect(confirmedBy("user:1", { ...(current as object), confirmedFields: undefined } as never, { category: "NAS" })).toEqual(["category"]);
  });

  it("takes a bare host name from what a device calls itself", () => {
    expect([shortName("nas01.local"), shortName("vault.lan."), shortName("web-1"), shortName("192.168.0.2"), shortName("  "), shortName(undefined), shortName("a b.local")]).toEqual(["nas01", "vault", "web-1", undefined, undefined, undefined, undefined]);
  });
});
