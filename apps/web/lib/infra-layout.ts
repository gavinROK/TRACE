import type { InfraDeviceCategory, InfraTopologyNode } from "./infra-types";

/**
 * Where everything goes on the map, before anyone moves anything.
 *
 * Two kinds of place:
 *
 *  - **Branches.** A device that something hangs off, or that hangs off
 *    something — a guest on its hypervisor, a server a person drew as
 *    plugged into a switch — is drawn in a tree that reads left to
 *    right: what is nearer the rest of the network on the left, what
 *    reaches the network through it to its right. A branch can be
 *    folded away.
 *  - **Everything else** is grouped by the network it is on (the first
 *    three parts of an IPv4 address — what is shown is "192.168.0.x", a
 *    fact about the addresses, not a claim about a subnet mask), and
 *    inside a network by what it is.
 *
 * The tree is made only from relationships TRACE has a record of —
 * read from a system that knows, concluded, or drawn by a person — and
 * each is drawn saying which (see InfraTopologyGraph). Grouping is not a
 * link: two devices in the same box share an address range and nothing
 * more. Nothing here invents a connection.
 *
 * Where a person has put a device is not this file's business: the map
 * applies those places over what is computed here.
 */
export const NODE_WIDTH = 196;
export const NODE_HEIGHT = 64;
const GAP_X = 20;
const GAP_Y = 30;
const MAX_COLUMNS = 5;
/** Branches: how far to the right each level sits, and how far apart the rows are. */
const BRANCH_GAP_X = 104;
const BRANCH_GAP_Y = 18;
const BRANCH_GAP = 26;
const NOTE_HEIGHT = 28;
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
/** What hangs off a device. */
export interface MapBranch {
  /** How many devices hang off it directly. */
  childCount: number;
  /** How many are folded away when it is collapsed — everything beneath it, at every level. */
  hiddenCount: number;
  collapsed: boolean;
}
/** A relationship, as far as the layout cares: which way it points and what kind it is. */
export interface MapLink {
  from: string;
  to: string;
  type: string;
}
export interface InfraMapLayout {
  /** Every device that is drawn. One folded away inside a collapsed branch has no place. */
  positions: Map<string, { x: number; y: number }>;
  groups: MapGroup[];
  tiers: MapTierLabel[];
  /** Devices that have something hanging off them. */
  branches: Map<string, MapBranch>;
  /** Devices folded away inside a collapsed branch. */
  hidden: Set<string>;
}
export interface MapLayoutOptions {
  links?: readonly MapLink[];
  /** Devices whose branches are folded away. */
  collapsed?: ReadonlySet<string>;
  /** Devices a person has put somewhere. One that is in no branch is then left out of its network's box:
   * it is not there any more, and a box drawn around an empty space says something that is not so. */
  placed?: ReadonlySet<string>;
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

const inOrder = (a: InfraTopologyNode, b: InfraTopologyNode) =>
  TIER_ORDER.indexOf(TIER_OF[a.category] ?? "unidentified") - TIER_ORDER.indexOf(TIER_OF[b.category] ?? "unidentified") || addressRank(a.address) - addressRank(b.address) || a.name.localeCompare(b.name);

/**
 * What each device hangs off, from the relationships on record. A
 * device has one place in the tree: where several relationships point
 * at it, what hosts it comes first (that is where it physically is),
 * then what it was said to be connected to, in the order recorded. The
 * others are still drawn as lines — they just do not decide its place.
 * A relationship that would put a device beneath itself is not followed.
 */
function parentsOf(nodes: readonly InfraTopologyNode[], links: readonly MapLink[]): Map<string, string> {
  const known = new Set(nodes.map((node) => node.id));
  const parent = new Map<string, string>();
  const wouldLoop = (child: string, candidate: string): boolean => {
    for (let at: string | undefined = candidate, steps = 0; at && steps <= known.size; at = parent.get(at), steps++) if (at === child) return true;
    return false;
  };
  const claim = (child: string, candidate: string | null | undefined): void => {
    if (!candidate || parent.has(child) || !known.has(child) || !known.has(candidate) || wouldLoop(child, candidate)) return;
    parent.set(child, candidate);
  };
  for (const type of ["HOSTS", "CONNECTED_TO"]) for (const link of links) if (link.type === type) claim(link.to, link.from);
  // What the inventory itself says a device runs on, when no relationship says so.
  for (const node of nodes) claim(node.id, node.parentDeviceId);
  return parent;
}

export function layoutInfraMap(nodes: InfraTopologyNode[], options: MapLayoutOptions = {}): InfraMapLayout {
  const collapsed = options.collapsed ?? new Set<string>();
  const parent = parentsOf(nodes, options.links ?? []);
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const children = new Map<string, InfraTopologyNode[]>();
  for (const [child, of] of parent) children.set(of, [...(children.get(of) ?? []), byId.get(child)!]);
  for (const list of children.values()) list.sort(inOrder);

  const positions = new Map<string, { x: number; y: number }>();
  const branches = new Map<string, MapBranch>();
  const hidden = new Set<string>();

  // --- Branches: left to right, a device vertically centred on what hangs off it. -----------
  const fold = (node: InfraTopologyNode): number => {
    let count = 0;
    for (const child of children.get(node.id) ?? []) {
      hidden.add(child.id);
      count += 1 + fold(child);
    }
    return count;
  };
  let cursor = 0;
  const placeBranch = (node: InfraTopologyNode, depth: number): number => {
    const beneath = children.get(node.id) ?? [];
    const x = depth * (NODE_WIDTH + BRANCH_GAP_X);
    if (beneath.length > 0 && collapsed.has(node.id)) branches.set(node.id, { childCount: beneath.length, hiddenCount: fold(node), collapsed: true });
    else if (beneath.length > 0) branches.set(node.id, { childCount: beneath.length, hiddenCount: 0, collapsed: false });
    if (beneath.length === 0 || collapsed.has(node.id)) {
      const y = cursor;
      cursor += NODE_HEIGHT + BRANCH_GAP_Y;
      positions.set(node.id, { x, y });
      return y;
    }
    const rows = beneath.map((child) => placeBranch(child, depth + 1));
    const y = (rows[0] + rows[rows.length - 1]) / 2;
    positions.set(node.id, { x, y });
    return y;
  };
  const trunks = nodes.filter((node) => !parent.has(node.id) && children.has(node.id)).sort(inOrder);
  for (const trunk of trunks) {
    placeBranch(trunk, 0);
    cursor += BRANCH_GAP;
  }

  // --- Everything that is not part of a branch: grouped by network, then by what it is. -----
  const placed = options.placed ?? new Set<string>();
  const loose = nodes.filter((node) => !parent.has(node.id) && !children.has(node.id) && !placed.has(node.id));
  const networks = new Map<string, InfraTopologyNode[]>();
  for (const node of loose) networks.set(networkOf(node.address), [...(networks.get(networkOf(node.address)) ?? []), node]);
  const rank = (label: string) => (label === NO_ADDRESS ? 2 : label === OTHER_ADDRESSES ? 1 : 0);
  // The busiest network first; devices with no address last.
  const ordered = [...networks.entries()].sort(([a, inA], [b, inB]) => rank(a) - rank(b) || inB.length - inA.length || a.localeCompare(b));

  const rowLimit = MAX_COLUMNS * NODE_WIDTH + (MAX_COLUMNS - 1) * GAP_X;
  const groups: MapGroup[] = [];
  const tiers: MapTierLabel[] = [];
  let groupY = trunks.length > 0 ? cursor - BRANCH_GAP - BRANCH_GAP_Y + GROUP_GAP : 0;
  if (trunks.length > 0 && loose.length > 0) {
    // Said once, above the boxes: these are on the map, just not in any branch of it.
    tiers.push({ id: "note:loose", label: "Not connected to anything yet", x: 0, y: groupY });
    groupY += NOTE_HEIGHT;
  }
  for (const [label, members] of ordered) {
    const innerX = GROUP_PADDING;
    let y = groupY + GROUP_HEADER + GROUP_PADDING / 2;
    let innerWidth = NODE_WIDTH;
    for (const tier of TIER_ORDER) {
      const inTier = members.filter((node) => (TIER_OF[node.category] ?? "unidentified") === tier).sort(inOrder);
      if (inTier.length === 0) continue;
      tiers.push({ id: `tier:${label}:${tier}`, label: TIER_LABEL[tier], x: innerX, y });
      y += TIER_HEADER;
      // Cards flow left to right and wrap, so nine unrelated devices make a grid rather than one long line.
      let x = innerX;
      for (const node of inTier) {
        if (x > innerX && x + NODE_WIDTH - innerX > rowLimit) {
          x = innerX;
          y += NODE_HEIGHT + GAP_Y;
        }
        positions.set(node.id, { x, y });
        x += NODE_WIDTH + GAP_X;
        innerWidth = Math.max(innerWidth, x - GAP_X - innerX);
      }
      y += NODE_HEIGHT + TIER_GAP;
    }
    const height = y - TIER_GAP + GROUP_PADDING - groupY;
    groups.push({ id: `network:${label}`, label, deviceCount: members.length, x: 0, y: groupY, width: innerWidth + GROUP_PADDING * 2, height });
    groupY += height + GROUP_GAP;
  }
  // Every box is as wide as the widest, so they read as one column of networks.
  const widest = Math.max(0, ...groups.map((group) => group.width));
  for (const group of groups) group.width = widest;

  // A device placed by hand needs no place from here, but is given one all the same — should the place it
  // was given ever be missing, it is still shown. So is anything not reached, which should not happen.
  let strayX = 0;
  for (const node of nodes) {
    if (!positions.has(node.id) && !hidden.has(node.id)) {
      positions.set(node.id, { x: strayX, y: groupY });
      strayX += NODE_WIDTH + GAP_X;
    }
  }
  return { positions, groups, tiers, branches, hidden };
}
