import { DEMO_DEVICES } from "../../../prisma/demo-network";
import { classify } from "./classifier";

/**
 * The demonstration network is what the browser tests and the
 * screenshots show. These hold the classifier to what it should
 * conclude about each device there — from the observations alone.
 */
const verdict = (name: string) => {
  const device = DEMO_DEVICES.find((candidate) => candidate.name === name);
  if (!device) throw new Error(`no demonstration device called ${name}`);
  return classify(device.observed);
};

describe("the demonstration network, as the classifier reads it", () => {
  it("does not call a server that shares storage a NAS — sharing storage is what it does, not what it is", () => {
    const tank = verdict("tank");
    expect(tank.category).toBe("SERVER");
    expect(tank.roles).toContain("Shares storage over SMB, NFS");
    // Nothing it said from outside is conclusive, and the confidence says so.
    expect(tank.confidenceLabel).toBe("uncertain");
  });

  it("calls a NAS appliance a NAS when the appliance says what it is", () => {
    const nas = verdict("diskstation");
    expect(nas).toMatchObject({ category: "NAS", label: "Synology NAS", confidenceLabel: "high" });
  });

  it("leaves a device that says nothing about itself unknown, however plausible a guess would be", () => {
    const silent = verdict("192.0.2.57");
    expect(silent.category).toBe("UNKNOWN");
    expect(silent.confidence).toBe(0);
    // Who made the network interface is recorded as that and no more.
    expect(silent.manufacturer).toMatchObject({ value: "Espressif", confidence: 40 });
    expect(verdict("core-switch").category).toBe("UNKNOWN");
  });

  it("reads a default gateway as a router without claiming to be sure", () => {
    expect(verdict("gateway")).toMatchObject({ category: "ROUTER", confidenceLabel: "likely" });
  });

  it("recognizes a hypervisor, its guests and a printer", () => {
    expect(verdict("pve1")).toMatchObject({ category: "HYPERVISOR", confidenceLabel: "high" });
    expect(verdict("web-1").category).toBe("VIRTUAL_MACHINE");
    expect(verdict("office-printer")).toMatchObject({ category: "PRINTER", confidenceLabel: "high" });
  });

  it("draws its map as a person would: every uplink names a device that exists, and nothing hangs off itself", () => {
    const uplinkOf = new Map(DEMO_DEVICES.map((device) => [device.name, device.uplink]));
    for (const device of DEMO_DEVICES) {
      if (device.uplink) expect(uplinkOf.has(device.uplink)).toBe(true);
      const seen = new Set<string>();
      for (let at: string | undefined = device.name; at; at = uplinkOf.get(at)) {
        expect(seen.has(at)).toBe(false);
        seen.add(at);
      }
    }
    // One device is left off the map on purpose: a map with something still to place is the honest picture.
    expect(DEMO_DEVICES.filter((device) => !device.uplink && !device.parent).map((device) => device.name)).toEqual(["gateway", "192.0.2.57"]);
  });

  it("uses only addresses reserved for documentation, so nothing done to it reaches a real machine", () => {
    for (const device of DEMO_DEVICES) expect(device.address).toMatch(/^192\.0\.2\.\d{1,3}$/);
  });
});
