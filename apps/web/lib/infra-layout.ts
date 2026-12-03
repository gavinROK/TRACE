import type { InfraDeviceCategory, InfraTopologyNode } from "./infra-types";

/**
 * Where everything goes on the map.
 *
 * Devices are grouped by the network they are on (the first three parts
 * of an IPv4 address — what is shown is "192.168.0.x", a fact about the
 * addresses, not a claim about a subnet mask), and inside a network by
 * what they are: network equipment first, then servers and storage, then
 * everything else, then what has not been identified. A device that
 * runs on another (a guest on its hypervisor) sits under it.
 *
 * Grouping is not a link. Lines are drawn only for relationships TRACE
 * has a record of; putting two devices in the same box says they share
 * an address range and nothing more.
 */
export const NODE_WIDTH = 196;
export const NODE_HEIGHT = 64;
const GAP_X = 20;
const GAP_Y = 30;
const MAX_COLUMNS = 5;
const MAX_CHILD_COLUMNS = 4;
const GROUP_PADDING = 24;
const GROUP_HEADER = 34;
const TIER_HEADER = 26;
const TIER_GAP = 18;
const GROUP_GAP = 44;

export type MapTier = "network" | "servers" | "other" | "unidentified";
export const TIER_LABEL: Record<MapTier, string> = {
  network: "Network",
  servers: "Servers and storage",
  other: "Other devices",
  unidentified: "Not identified yet",
};
const TIER_ORDER: MapTier[] = ["network", "servers", "other", "unidentified"];
const TIER_OF: Record<InfraDeviceCategory, MapTier> = {
  ROUTER: "network",
  FIREWALL: "network",
  MANAGED_SWITCH: "network",
  ACCESS_POINT: "network",
  HYPERVISOR: "servers",
  PHYSICAL_SERVER: "servers",
  SERVER: "servers",
  VIRTUAL_MACHINE: "servers",
  CONTAINER: "servers",
  NAS: "servers",
  STORAGE_DEVICE: "servers",
  KVM: "servers",
  WORKSTATION: "other",
  PRINTER: "other",
  MOBILE_DEVICE: "other",
  IOT_DEVICE: "other",
  UNKNOWN: "unidentified",
  // "Something answered on the network" — the placeholder discovery gives a device before anything
  // says what it is. It is not network equipment, and drawing it beside the routers would say it is.
  GENERIC_NETWORK_DEVICE: "unidentified",
};

export interface MapGroup {
  id: string;
  /** "192.168.0.x", or what to say when there is no such thing. */
  label: string;
  deviceCount: number;
  x: number;
  y: number;
  width: number;
  height: number;
}
export interface MapTierLabel {
  id: string;
  label: string;
  x: number;
  y: number;
}
export interface InfraMapLayout {
  positions: Map<string, { x: number; y: number }>;
  groups: MapGroup[];
  tiers: MapTierLabel[];
}

const NO_ADDRESS = "No address recorded";
const OTHER_ADDRESSES = "Other addresses";

/** The network a device is shown in, from its address alone. */
export function networkOf(address: string | null | undefined): string {
  if (!address) return NO_ADDRESS;
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.\d{1,3}$/.exec(address.trim());
  return ipv4 ? `${ipv4[1]}.${ipv4[2]}.${ipv4[3]}.x` : OTHER_ADDRESSES;
}

/** Addresses in the order a person reads them: 192.168.0.9 before 192.168.0.10. */
function addressRank(address: string | null | undefined): number {
  const parts = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(address ?? "");
  return parts ? parts.slice(1).reduce((rank, part) => rank * 256 + Number(part), 0) : Number.MAX_SAFE_INTEGER;
}

interface Unit {
  node: InfraTopologyNode;
  children: Unit[];
  width: number;
  height: number;
}

export function layoutInfraMap(nodes: InfraTopologyNode[]): InfraMapLayout {
  const known = new Set(nodes.map((node) => node.id));
  const byParent = new Map<string, InfraTopologyNode[]>();
  const roots: InfraTopologyNode[] = [];
  for (const node of nodes) {
    // A device whose host is not on the map (filtered out, or not visible to this person) stands on its own.
    if (node.parentDeviceId && known.has(node.parentDeviceId) && node.parentDeviceId !== node.id) {
      byParent.set(node.parentDeviceId, [...(byParent.get(node.parentDeviceId) ?? []), node]);
    } else {
      roots.push(node);
    }
  }
  const inOrder = (a: InfraTopologyNode, b: InfraTopologyNode) => addressRank(a.address) - addressRank(b.address) || a.name.localeCompare(b.name);

  // A device and whatever runs on it, measured as one block: the device on top, its guests in rows beneath.
  const seen = new Set<string>();
  const measure = (node: InfraTopologyNode): Unit => {
    seen.add(node.id);
    const children = (byParent.get(node.id) ?? []).filter((child) => !seen.has(child.id)).sort(inOrder).map(measure);
    if (children.length === 0) return { node, children, width: NODE_WIDTH, height: NODE_HEIGHT };
    let width = 0;
    let height = NODE_HEIGHT + GAP_Y;
    for (let start = 0; start < children.length; start += MAX_CHILD_COLUMNS) {
      const row = children.slice(start, start + MAX_CHILD_COLUMNS);
      width = Math.max(width, row.reduce((sum, child) => sum + child.width, 0) + GAP_X * (row.length - 1));
      height += Math.max(...row.map((child) => child.height)) + (start + MAX_CHILD_COLUMNS < children.length ? GAP_Y : 0);
    }
    return { node, children, width: Math.max(NODE_WIDTH, width), height };
  };

  const positions = new Map<string, { x: number; y: number }>();
  const place = (unit: Unit, x: number, y: number): void => {
    positions.set(unit.node.id, { x: x + (unit.width - NODE_WIDTH) / 2, y });
    let rowY = y + NODE_HEIGHT + GAP_Y;
    for (let start = 0; start < unit.children.length; start += MAX_CHILD_COLUMNS) {
      const row = unit.children.slice(start, start + MAX_CHILD_COLUMNS);
      const rowWidth = row.reduce((sum, child) => sum + child.width, 0) + GAP_X * (row.length - 1);
      let childX = x + (unit.width - rowWidth) / 2;
      for (const child of row) {
        place(child, childX, rowY);
        childX += child.width + GAP_X;
      }
      rowY += Math.max(...row.map((child) => child.height)) + GAP_Y;
    }
  };

  // Networks: the busiest first; devices with no address last.
  const networks = new Map<string, InfraTopologyNode[]>();
  for (const root of roots) networks.set(networkOf(root.address), [...(networks.get(networkOf(root.address)) ?? []), root]);
  const rank = (label: string) => (label === NO_ADDRESS ? 2 : label === OTHER_ADDRESSES ? 1 : 0);
  const ordered = [...networks.entries()].sort(([a, inA], [b, inB]) => rank(a) - rank(b) || inB.length - inA.length || a.localeCompare(b));

  const rowLimit = MAX_COLUMNS * NODE_WIDTH + (MAX_COLUMNS - 1) * GAP_X;
  const groups: MapGroup[] = [];
  const tiers: MapTierLabel[] = [];
  let groupY = 0;
  for (const [label, members] of ordered) {
    const innerX = GROUP_PADDING;
    let y = groupY + GROUP_HEADER + GROUP_PADDING / 2;
    let innerWidth = NODE_WIDTH;
    let count = 0;
    for (const tier of TIER_ORDER) {
      const units = members.filter((node) => TIER_OF[node.category] === tier).sort(inOrder).map(measure);
      if (units.length === 0) continue;
      tiers.push({ id: `tier:${label}:${tier}`, label: TIER_LABEL[tier], x: innerX, y });
      y += TIER_HEADER;
      // Blocks flow left to right and wrap, so nine unrelated devices make a grid rather than one long line.
      let x = innerX;
      let rowHeight = 0;
      for (const unit of units) {
        if (x > innerX && x + unit.width - innerX > rowLimit) {
          x = innerX;
          y += rowHeight + GAP_Y;
          rowHeight = 0;
        }
        place(unit, x, y);
        x += unit.width + GAP_X;
        innerWidth = Math.max(innerWidth, x - GAP_X - innerX);
        rowHeight = Math.max(rowHeight, unit.height);
        const size = (block: Unit): number => 1 + block.children.reduce((sum, child) => sum + size(child), 0);
        count += size(unit);
      }
      y += rowHeight + TIER_GAP;
    }
    const height = y - TIER_GAP + GROUP_PADDING - groupY;
    groups.push({ id: `network:${label}`, label, deviceCount: count, x: 0, y: groupY, width: innerWidth + GROUP_PADDING * 2, height });
    groupY += height + GROUP_GAP;
  }
  // Every box is as wide as the widest, so they read as one column of networks.
  const widest = Math.max(0, ...groups.map((group) => group.width));
  for (const group of groups) group.width = widest;

  // Anything not reached (a loop in the recorded hosting, which should not exist) is still shown, not dropped.
  let strayX = 0;
  for (const node of nodes) {
    if (!positions.has(node.id)) {
      positions.set(node.id, { x: strayX, y: groupY });
      strayX += NODE_WIDTH + GAP_X;
    }
  }
  return { positions, groups, tiers };
}
