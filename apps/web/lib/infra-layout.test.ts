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

describe("branches: what hangs off what", () => {
  const link = (from: string, to: string, type = "CONNECTED_TO") => ({ from, to, type });
  // gateway → switch → { pve1 → { web-1, db-1 }, nas, printer }, and one device nobody has connected to anything.
  const lab = [
    device("gateway", "ROUTER", "192.168.0.1"),
    device("switch", "MANAGED_SWITCH", "192.168.0.2"),
    device("pve1", "HYPERVISOR", "192.168.0.10"),
    device("web-1", "VIRTUAL_MACHINE", "192.168.0.21", "pve1"),
    device("db-1", "VIRTUAL_MACHINE", "192.168.0.22", "pve1"),
    device("nas", "NAS", "192.168.0.31"),
    device("printer", "PRINTER", "192.168.0.40"),
    device("mystery", "UNKNOWN", "192.168.0.57"),
  ];
  const links = [link("gateway", "switch"), link("switch", "pve1"), link("switch", "nas"), link("switch", "printer"), link("pve1", "web-1", "HOSTS"), link("pve1", "db-1", "HOSTS")];

  it("reads left to right: each device is to the right of what it hangs off, and level with its siblings", () => {
    const { positions } = layoutInfraMap(lab, { links });
    const at = (id: string) => positions.get(id)!;
    expect(at("gateway").x).toBe(0);
    expect(at("switch").x).toBeGreaterThanOrEqual(at("gateway").x + NODE_WIDTH);
    for (const child of ["pve1", "nas", "printer"]) expect(at(child).x).toBe(at("switch").x + (at("switch").x - at("gateway").x));
    for (const guest of ["web-1", "db-1"]) expect(at(guest).x).toBeGreaterThanOrEqual(at("pve1").x + NODE_WIDTH);
    // Siblings are stacked, and nothing is on top of anything else.
    const placed = [...positions.values()];
    for (let a = 0; a < placed.length; a++) for (let b = a + 1; b < placed.length; b++) expect(overlaps(placed[a], placed[b])).toBe(false);
  });

  it("centres a device on what hangs off it, so the branch can be followed by eye", () => {
    const { positions } = layoutInfraMap(lab, { links });
    const y = (id: string) => positions.get(id)!.y;
    expect(y("pve1")).toBeCloseTo((y("web-1") + y("db-1")) / 2);
    expect(y("switch")).toBeCloseTo((y("pve1") + y("printer")) / 2);
    expect(y("gateway")).toBeCloseTo(y("switch"));
    // Servers before the printer: the same order as everywhere else.
    expect(y("pve1")).toBeLessThan(y("nas"));
    expect(y("nas")).toBeLessThan(y("printer"));
  });

  it("keeps what is not connected to anything out of the tree, in its network's box below, and says so", () => {
    const { positions, groups, tiers } = layoutInfraMap(lab, { links });
    const lowestBranch = Math.max(...["gateway", "switch", "pve1", "web-1", "db-1", "nas", "printer"].map((id) => positions.get(id)!.y));
    expect(positions.get("mystery")!.y).toBeGreaterThan(lowestBranch + NODE_HEIGHT);
    expect(groups).toEqual([expect.objectContaining({ label: "192.168.0.x", deviceCount: 1 })]);
    expect(tiers.map((tier) => tier.label)).toEqual(["Not connected to anything yet", "Not identified yet"]);
    // With no branches at all there is nothing to contrast with, so nothing is said.
    expect(layoutInfraMap(lab.filter((node) => node.parentDeviceId === null), {}).tiers.map((tier) => tier.label)).not.toContain("Not connected to anything yet");
  });

  it("leaves a device someone has put somewhere out of its network's box, and draws no box around nothing", () => {
    const withBox = layoutInfraMap(lab, { links });
    expect(withBox.groups).toHaveLength(1);
    const moved = layoutInfraMap(lab, { links, placed: new Set(["mystery"]) });
    expect(moved.groups).toEqual([]);
    expect(moved.tiers).toEqual([]);
    // It still has a place to fall back on, and the branches are where they were.
    expect(moved.positions.has("mystery")).toBe(true);
    for (const id of ["gateway", "switch", "pve1", "nas"]) expect(moved.positions.get(id)).toEqual(withBox.positions.get(id));
  });

  it("says what hangs off each device, and folds a branch away when asked", () => {
    const open = layoutInfraMap(lab, { links });
    expect(open.branches.get("switch")).toEqual({ childCount: 3, hiddenCount: 0, collapsed: false });
    expect(open.branches.get("pve1")).toEqual({ childCount: 2, hiddenCount: 0, collapsed: false });
    expect(open.branches.has("nas")).toBe(false);
    expect(open.hidden.size).toBe(0);

    const folded = layoutInfraMap(lab, { links, collapsed: new Set(["switch"]) });
    expect(folded.branches.get("switch")).toEqual({ childCount: 3, hiddenCount: 5, collapsed: true });
    expect([...folded.hidden].sort()).toEqual(["db-1", "nas", "printer", "pve1", "web-1"]);
    // What is folded away has no place; everything else still does.
    expect([...folded.positions.keys()].sort()).toEqual(["gateway", "mystery", "switch"]);
    // Folding takes up less room.
    expect(folded.positions.get("mystery")!.y).toBeLessThan(open.positions.get("mystery")!.y);
  });

  it("uses what the inventory says a device runs on when no relationship says so", () => {
    const { positions, branches } = layoutInfraMap([device("pve1", "HYPERVISOR", "192.168.0.10"), device("web-1", "VIRTUAL_MACHINE", "10.9.9.21", "pve1")]);
    expect(branches.get("pve1")).toMatchObject({ childCount: 1 });
    expect(positions.get("web-1")!.x).toBeGreaterThan(positions.get("pve1")!.x);
  });

  it("gives a device one place when two things point at it: what hosts it, before what it is connected to", () => {
    const nodes = [device("switch", "MANAGED_SWITCH", "192.168.0.2"), device("pve1", "HYPERVISOR", "192.168.0.10"), device("vm", "VIRTUAL_MACHINE", "192.168.0.21")];
    const { positions, branches } = layoutInfraMap(nodes, { links: [link("switch", "vm"), link("switch", "pve1"), link("pve1", "vm", "HOSTS")] });
    expect(branches.get("pve1")).toMatchObject({ childCount: 1 });
    expect(branches.get("switch")).toMatchObject({ childCount: 1 });
    expect(positions.get("vm")!.x).toBeGreaterThan(positions.get("pve1")!.x);
  });

  it("does not follow a relationship that would put a device beneath itself, or one that names a device not on the map", () => {
    const nodes = [device("a", "SERVER", "192.168.0.2"), device("b", "SERVER", "192.168.0.3"), device("c", "SERVER", "192.168.0.4")];
    const { positions, hidden } = layoutInfraMap(nodes, { links: [link("a", "b"), link("b", "c"), link("c", "a"), link("ghost", "a"), link("a", "ghost")] });
    expect(positions.size).toBe(3);
    expect(hidden.size).toBe(0);
    expect(positions.get("a")!.x).toBeLessThan(positions.get("b")!.x);
    expect(positions.get("b")!.x).toBeLessThan(positions.get("c")!.x);
  });

  it("lays out a large network without putting anything on top of anything else", () => {
    // Three switches off one router, forty devices on each, and sixty nobody has connected.
    const nodes = [device("router", "ROUTER", "10.0.0.1")];
    const big: { from: string; to: string; type: string }[] = [];
    for (let s = 1; s <= 3; s++) {
      nodes.push(device(`sw${s}`, "MANAGED_SWITCH", `10.0.${s}.1`));
      big.push(link("router", `sw${s}`));
      for (let d = 2; d <= 41; d++) {
        nodes.push(device(`h${s}-${d}`, "SERVER", `10.0.${s}.${d}`));
        big.push(link(`sw${s}`, `h${s}-${d}`));
      }
    }
    for (let d = 1; d <= 60; d++) nodes.push(device(`loose${d}`, "UNKNOWN", `172.16.${d % 3}.${d}`));
    const { positions, groups } = layoutInfraMap(nodes, { links: big });
    expect(positions.size).toBe(nodes.length);
    const cells = new Set([...positions.values()].map((at) => `${Math.round(at.x / 10)}:${Math.round(at.y / 10)}`));
    expect(cells.size).toBe(nodes.length);
    expect(groups.map((group) => group.deviceCount).reduce((sum, count) => sum + count, 0)).toBe(60);
  });
});
