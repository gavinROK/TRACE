"use client";

import { useCallback, useMemo, useState, type CSSProperties } from "react";
import { Background, ConnectionLineType, Controls, MiniMap, ReactFlow, ReactFlowProvider, type Connection, type Edge, type Node, type NodeChange, type NodeProps } from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import type { InfraTopologyEdge, InfraTopologySnapshot, MapPosition } from "@/lib/infra-types";
import { layoutInfraMap, NODE_HEIGHT, NODE_WIDTH, type MapGroup, type MapTierLabel } from "@/lib/infra-layout";
import { describeLink } from "@/lib/infra-links";
import { InfraDeviceNode, type InfraDeviceNodeType } from "./InfraDeviceNode";

type GroupNode = Node<MapGroup & Record<string, unknown>, "mapGroup">;
type TierNode = Node<MapTierLabel & Record<string, unknown>, "mapTier">;

/** A network: the devices whose addresses start the same way. A box, not a link. */
function MapGroupNode({ data }: NodeProps<GroupNode>) {
  return (
    <div className="h-full w-full rounded-xl border border-line bg-panel/40">
      <div className="flex items-baseline gap-2 px-4 pt-2.5">
        <span className="font-mono text-xs font-medium text-muted">{data.label}</span>
        <span className="text-2xs text-faint">
          {data.deviceCount} {data.deviceCount === 1 ? "device" : "devices"}
        </span>
      </div>
    </div>
  );
}

function MapTierNode({ data }: NodeProps<TierNode>) {
  return <div className="text-2xs font-medium tracking-wide whitespace-nowrap text-faint uppercase">{data.label}</div>;
}

const nodeTypes = { infraDevice: InfraDeviceNode, mapGroup: MapGroupNode, mapTier: MapTierNode };

const NOT_DRAGGED: Record<string, MapPosition> = {};

/** A map that fits on the screen needs no second, smaller map of itself. */
const MINIMAP_FROM = 12;

function miniMapColor(node: Node): string {
  if (node.type !== "infraDevice") return "transparent";
  const data = node.data as { onlineState?: string; enrollmentStatus?: string };
  if (data.onlineState === "OFFLINE") return "var(--color-danger)";
  return data.enrollmentStatus === "ENROLLED" ? "var(--color-accent)" : "var(--color-faint)";
}

/** How a line is drawn says where it came from: read from a system that knows, concluded by TRACE, or drawn by a person. */
function lineStyle(kind: InfraTopologyEdge["kind"], selected: boolean): CSSProperties {
  const strokeWidth = selected ? 2.5 : 1.5;
  if (kind === "VERIFIED") return { stroke: "var(--color-accent)", strokeWidth };
  if (kind === "MANUAL") return { stroke: selected ? "var(--color-fg)" : "var(--color-muted)", strokeWidth };
  return { stroke: selected ? "var(--color-fg)" : "var(--color-faint)", strokeDasharray: "4 4", strokeWidth };
}

export interface InfraTopologyGraphProps {
  snapshot: InfraTopologySnapshot;
  selectedId: string | null;
  onSelect: (id: string) => void;
  /** Whether the person looking may arrange the map. Without it the map can only be read. */
  canEdit?: boolean;
  /** Where people have put devices: these places win over the computed layout. */
  placed?: Record<string, MapPosition>;
  /** Devices were dragged somewhere and let go. */
  onPlace?: (positions: Record<string, MapPosition>) => void;
  /** A line was dragged from one device (`from`) onto another (`to`): `to` hangs off `from`. */
  onLink?: (fromDeviceId: string, toDeviceId: string) => void;
  selectedLinkId?: string | null;
  onSelectLink?: (linkId: string | null) => void;
}

/**
 * What the marks mean. It sits above the map rather than floating on it:
 * a key laid over the picture hides whatever is drawn in that corner.
 */
function Legend() {
  const dot = (tone: string, label: string) => (
    <span className="flex items-center gap-1.5">
      <span className={`size-2 rounded-full ${tone}`} aria-hidden />
      {label}
    </span>
  );
  const line = (style: string, label: string) => (
    <span className="flex items-center gap-1.5">
      <span className={`w-5 border-t ${style}`} aria-hidden /> {label}
    </span>
  );
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-1 border-b border-line px-5 py-2 text-2xs text-muted" aria-label="What the map shows">
      {dot("bg-ok", "Online")}
      {dot("bg-danger", "Offline")}
      {dot("bg-faint", "Not checked")}
      <span className="flex items-center gap-1.5">
        <span className="h-3 w-5 rounded-sm border border-line-strong" aria-hidden /> Managed
      </span>
      <span className="flex items-center gap-1.5">
        <span className="h-3 w-5 rounded-sm border border-dashed border-line-strong" aria-hidden /> Found, not managed
      </span>
      {line("border-accent", "Read from a device")}
      {line("border-dashed border-faint", "Inferred")}
      {line("border-muted", "Drawn by a person")}
      <span className="text-faint xl:ml-auto">A box is an address range, not a link.</span>
    </div>
  );
}

function InfraTopologyGraphInner({ snapshot, selectedId, onSelect, canEdit = false, placed, onPlace, onLink, selectedLinkId = null, onSelectLink }: InfraTopologyGraphProps) {
  /** Branches folded away. Kept while the map is open; folding is a way of looking, not a fact about the network. */
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  /** Where devices are while they are being dragged — good only until what is kept (`placed`) changes. */
  const [drag, setDrag] = useState<{ over: typeof placed; at: Record<string, MapPosition> }>({ over: placed, at: {} });
  const dragged = drag.over === placed ? drag.at : NOT_DRAGGED;

  const toggleBranch = useCallback((id: string) => {
    setCollapsed((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const layout = useMemo(() => layoutInfraMap(snapshot.nodes, { links: snapshot.edges, collapsed, placed: new Set(Object.keys(placed ?? {})) }), [snapshot.nodes, snapshot.edges, collapsed, placed]);

  const nodes = useMemo(() => {
    const fixed = { draggable: false, selectable: false, focusable: false, connectable: false, deletable: false } as const;
    const groups: GroupNode[] = layout.groups.map((group) => ({
      id: group.id,
      type: "mapGroup",
      position: { x: group.x, y: group.y },
      data: { ...group },
      width: group.width,
      height: group.height,
      zIndex: 0,
      ...fixed,
    }));
    const tiers: TierNode[] = layout.tiers.map((tier) => ({ id: tier.id, type: "mapTier", position: { x: tier.x, y: tier.y }, data: { ...tier }, zIndex: 1, ...fixed }));
    const devices: InfraDeviceNodeType[] = snapshot.nodes
      .filter((node) => !layout.hidden.has(node.id))
      .map((node) => ({
        id: node.id,
        type: "infraDevice",
        // Where someone put it, if anyone did; otherwise where the layout says.
        position: dragged[node.id] ?? placed?.[node.id] ?? layout.positions.get(node.id) ?? { x: 0, y: 0 },
        data: { ...node, canEdit, branch: layout.branches.get(node.id), onToggleBranch: toggleBranch },
        // The card's size is known, so nothing waits to be measured before it is drawn or dragged.
        width: NODE_WIDTH,
        height: NODE_HEIGHT,
        measured: { width: NODE_WIDTH, height: NODE_HEIGHT },
        selected: node.id === selectedId,
        draggable: canEdit,
        deletable: false,
        zIndex: 2,
      }));
    return [...groups, ...tiers, ...devices];
  }, [layout, snapshot.nodes, selectedId, placed, dragged, canEdit, toggleBranch]);

  const edges: Edge[] = useMemo(
    () =>
      snapshot.edges
        // A line into a folded branch has nowhere to go.
        .filter((edge) => !layout.hidden.has(edge.from) && !layout.hidden.has(edge.to))
        .map((edge) => ({
          id: edge.id,
          source: edge.from,
          target: edge.to,
          type: "smoothstep",
          zIndex: 1,
          selected: edge.id === selectedLinkId,
          deletable: false,
          interactionWidth: 24,
          // Hosting is worth saying; a plain connection is what a line already means.
          label: edge.type === "CONNECTED_TO" && edge.kind !== "INFERRED" ? undefined : describeLink(edge),
          labelStyle: { fill: "var(--color-faint)", fontSize: 10 },
          labelBgStyle: { fill: "var(--color-canvas)", fillOpacity: 0.85 },
          style: lineStyle(edge.kind, edge.id === selectedLinkId),
          ariaLabel: `${snapshot.nodes.find((node) => node.id === edge.from)?.name ?? "A device"} ${describeLink(edge)} ${snapshot.nodes.find((node) => node.id === edge.to)?.name ?? "a device"}`,
        })),
    [snapshot.edges, snapshot.nodes, layout.hidden, selectedLinkId],
  );

  const onNodesChange = useCallback((changes: NodeChange[]) => {
    const moved = changes.flatMap((change) => (change.type === "position" && change.position ? [[change.id, { x: change.position.x, y: change.position.y }] as const] : []));
    if (moved.length > 0) setDrag((current) => ({ over: placed, at: { ...(current.over === placed ? current.at : {}), ...Object.fromEntries(moved) } }));
  }, [placed]);

  const alreadyLinked = useCallback((a: string, b: string) => snapshot.edges.some((edge) => (edge.from === a && edge.to === b) || (edge.from === b && edge.to === a)), [snapshot.edges]);

  if (snapshot.nodes.length === 0) {
    return <div className="flex h-full items-center justify-center text-sm text-faint">No devices match.</div>;
  }

  return (
    <div className="flex h-full flex-col">
      <Legend />
      <div className="min-h-0 flex-1">
        <ReactFlow
          nodes={nodes}
          edges={edges}
          nodeTypes={nodeTypes}
          onNodesChange={onNodesChange}
          onNodeClick={(_, node) => {
            if (node.type === "infraDevice") onSelect(node.id);
          }}
          onNodeDragStop={(_, _node, all) => {
            const places = Object.fromEntries(all.filter((moved) => moved.type === "infraDevice").map((moved) => [moved.id, { x: Math.round(moved.position.x), y: Math.round(moved.position.y) }]));
            if (Object.keys(places).length > 0) onPlace?.(places);
          }}
          onEdgeClick={(_, edge) => onSelectLink?.(edge.id)}
          onPaneClick={() => onSelectLink?.(null)}
          onConnect={(connection: Connection) => {
            if (connection.source && connection.target && connection.source !== connection.target) onLink?.(connection.source, connection.target);
          }}
          isValidConnection={(connection) => Boolean(connection.source && connection.target) && connection.source !== connection.target && !alreadyLinked(connection.source, connection.target)}
          nodesDraggable={canEdit}
          nodesConnectable={canEdit}
          // A click that wobbles is still a click, not a move.
          nodeDragThreshold={4}
          connectionRadius={36}
          connectionLineType={ConnectionLineType.SmoothStep}
          // Nothing on the map is removed with a key: devices are removed in the inventory, connections with their own button.
          deleteKeyCode={null}
          fitView
          fitViewOptions={{ padding: 0.12, maxZoom: 1.1, minZoom: 0.35 }}
          minZoom={0.2}
          colorMode="dark"
          // The library's own credit stays on the map, out of the way of the controls and the small map.
          attributionPosition="bottom-center"
        >
          <Background color="var(--color-line)" gap={24} />
          <Controls showInteractive={false} />
          {snapshot.nodes.length > MINIMAP_FROM ? <MiniMap pannable zoomable nodeColor={miniMapColor} ariaLabel="Whole map" /> : null}
        </ReactFlow>
      </div>
    </div>
  );
}

export function InfraTopologyGraph(props: InfraTopologyGraphProps) {
  return (
    <ReactFlowProvider>
      <InfraTopologyGraphInner {...props} />
    </ReactFlowProvider>
  );
}
