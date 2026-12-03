import { describe, expect, it } from "vitest";
import { layoutInfraMap, networkOf, NODE_HEIGHT, NODE_WIDTH } from "./infra-layout";
import type { InfraDeviceCategory, InfraTopologyNode } from "./infra-types";

const device = (id: string, category: InfraDeviceCategory, address: string | null, parentDeviceId: string | null = null): InfraTopologyNode => ({
  id, name: id, category, onlineState: "ONLINE", enrollmentStatus: "ENROLLED", parentDeviceId, address,
});
const overlaps = (a: { x: number; y: number }, b: { x: number; y: number }) => Math.abs(a.x - b.x) < NODE_WIDTH && Math.abs(a.y - b.y) < NODE_HEIGHT;

describe("where devices go on the map", () => {
  it("names a network by what its addresses share, and says so when there is no address", () => {
    expect(networkOf("192.168.0.90")).toBe("192.168.0.x");
    expect(networkOf("10.4.12.9")).toBe("10.4.12.x");
    expect(networkOf("fe80::1")).toBe("Other addresses");
    expect(networkOf(null)).toBe("No address recorded");
  });

  it("makes a grid of unrelated devices instead of one long line, with nothing on top of anything else", () => {
    // A lab as discovery leaves it: nine devices, nothing known about how they connect.
    const nodes = ["1", "9", "10", "21", "40", "57", "101", "150", "200"].map((last) => device(`d${last}`, "UNKNOWN", `192.168.0.${last}`));
    const { positions, groups } = layoutInfraMap(nodes);
    const placed = nodes.map((node) => positions.get(node.id)!);
    expect(new Set(placed.map((position) => position.y)).size).toBeGreaterThan(1); // more than one row
    expect(Math.max(...placed.map((position) => position.x)) + NODE_WIDTH).toBeLessThan(1200); // and not a mile wide
    for (let a = 0; a < placed.length; a++) for (let b = a + 1; b < placed.length; b++) expect(overlaps(placed[a], placed[b])).toBe(false);
    expect(groups).toEqual([expect.objectContaining({ label: "192.168.0.x", deviceCount: 9 })]);
    // In reading order by address: .9 comes before .10, and .10 before .101 — not the order of the text.
    const reading = (id: string) => positions.get(id)!.y * 10_000 + positions.get(id)!.x;
    expect(reading("d9")).toBeLessThan(reading("d10"));
    expect(reading("d10")).toBeLessThan(reading("d101"));
  });

  it("puts network equipment above servers, servers above everything else, and what is not identified last", () => {
    const { positions, tiers } = layoutInfraMap([
      device("printer", "PRINTER", "192.168.0.40"),
      device("mystery", "UNKNOWN", "192.168.0.57"),
      device("nas", "NAS", "192.168.0.31"),
      device("gateway", "ROUTER", "192.168.0.1"),
    ]);
    const y = (id: string) => positions.get(id)!.y;
    expect(y("gateway")).toBeLessThan(y("nas"));
    expect(y("nas")).toBeLessThan(y("printer"));
    expect(y("printer")).toBeLessThan(y("mystery"));
    expect(tiers.map((tier) => tier.label)).toEqual(["Network", "Servers and storage", "Other devices", "Not identified yet"]);
  });

  it("does not draw a device nobody has identified among the network equipment", () => {
    // GENERIC_NETWORK_DEVICE is what discovery calls something that answered, before anything says what it is.
    const { positions, tiers } = layoutInfraMap([device("gateway", "ROUTER", "192.168.0.1"), device("answered", "GENERIC_NETWORK_DEVICE", "192.168.0.44"), device("mystery", "UNKNOWN", "192.168.0.57")]);
    expect(positions.get("answered")!.y).toBeGreaterThan(positions.get("gateway")!.y);
    expect(positions.get("answered")!.y).toBe(positions.get("mystery")!.y);
    expect(tiers.map((tier) => tier.label)).toEqual(["Network", "Not identified yet"]);
  });

  it("puts what runs on a device under it, whatever addresses the guests have", () => {
    const { positions, groups } = layoutInfraMap([
      device("pve1", "HYPERVISOR", "192.168.0.10"),
      device("web-1", "VIRTUAL_MACHINE", "10.9.9.21", "pve1"),
      device("db-1", "VIRTUAL_MACHINE", null, "pve1"),
    ]);
    const host = positions.get("pve1")!;
    for (const guest of ["web-1", "db-1"]) expect(positions.get(guest)!.y).toBeGreaterThan(host.y + NODE_HEIGHT);
    // The host is centred over its guests, and all three count as one network's devices.
    expect(host.x).toBeCloseTo((positions.get("web-1")!.x + positions.get("db-1")!.x) / 2);
    expect(groups).toEqual([expect.objectContaining({ label: "192.168.0.x", deviceCount: 3 })]);
  });

  it("gives each network its own box, the busiest first, and keeps every box clear of the others", () => {
    const { groups, positions } = layoutInfraMap([
      device("a", "SERVER", "10.0.5.2"),
      device("b", "SERVER", "192.168.0.2"),
      device("c", "SERVER", "192.168.0.3"),
      device("nowhere", "UNKNOWN", null),
    ]);
    expect(groups.map((group) => group.label)).toEqual(["192.168.0.x", "10.0.5.x", "No address recorded"]);
    for (let index = 1; index < groups.length; index++) expect(groups[index].y).toBeGreaterThanOrEqual(groups[index - 1].y + groups[index - 1].height);
    // Each device is inside its own network's box.
    const inside = (id: string, label: string) => {
      const box = groups.find((group) => group.label === label)!;
      const at = positions.get(id)!;
      return at.x >= box.x && at.y >= box.y && at.x + NODE_WIDTH <= box.x + box.width && at.y + NODE_HEIGHT <= box.y + box.height;
    };
    expect([inside("a", "10.0.5.x"), inside("b", "192.168.0.x"), inside("nowhere", "No address recorded")]).toEqual([true, true, true]);
  });

  it("shows a guest whose host is not on the map, and survives hosting recorded as a loop", () => {
    const orphan = layoutInfraMap([device("vm", "VIRTUAL_MACHINE", "192.168.0.21", "not-here")]);
    expect(orphan.positions.has("vm")).toBe(true);
    const loop = layoutInfraMap([device("x", "SERVER", "192.168.0.2", "y"), device("y", "SERVER", "192.168.0.3", "x")]);
    expect(loop.positions.size).toBe(2);
  });
});
