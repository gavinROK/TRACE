"use client";

import { useMemo } from "react";
import { Background, Controls, MiniMap, ReactFlow, ReactFlowProvider, type Edge, type Node, type NodeProps } from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import type { InfraTopologySnapshot } from "@/lib/infra-types";
import { layoutInfraMap, type MapGroup, type MapTierLabel } from "@/lib/infra-layout";
import { InfraDeviceNode, type InfraDeviceNodeType } from "./InfraDeviceNode";

const EDGE_LABEL: Record<string, string> = { HOSTS: "hosts", CONNECTED_TO: "connected to", DEPENDS_ON: "depends on" };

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
  return <div className="text-2xs font-medium tracking-wide text-faint uppercase">{data.label}</div>;
}

const nodeTypes = { infraDevice: InfraDeviceNode, mapGroup: MapGroupNode, mapTier: MapTierNode };

/** A map that fits on the screen needs no second, smaller map of itself. */
const MINIMAP_FROM = 12;

function miniMapColor(node: Node): string {
  if (node.type !== "infraDevice") return "transparent";
  const data = node.data as { onlineState?: string; enrollmentStatus?: string };
  if (data.onlineState === "OFFLINE") return "var(--color-danger)";
  return data.enrollmentStatus === "ENROLLED" ? "var(--color-accent)" : "var(--color-faint)";
}

interface InfraTopologyGraphProps {
  snapshot: InfraTopologySnapshot;
  selectedId: string | null;
  onSelect: (id: string) => void;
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
      <span className="flex items-center gap-1.5">
        <span className="w-5 border-t border-accent" aria-hidden /> Verified link
      </span>
      <span className="flex items-center gap-1.5">
        <span className="w-5 border-t border-dashed border-faint" aria-hidden /> Inferred
      </span>
      <span className="text-faint lg:ml-auto">A box groups devices whose addresses start the same way. It is not a link.</span>
    </div>
  );
}

function InfraTopologyGraphInner({ snapshot, selectedId, onSelect }: InfraTopologyGraphProps) {
  const layout = useMemo(() => layoutInfraMap(snapshot.nodes), [snapshot.nodes]);

  const nodes = useMemo(() => {
    const fixed = { draggable: false, selectable: false, focusable: false, connectable: false } as const;
    const groups: GroupNode[] = layout.groups.map((group) => ({
      id: group.id,
      type: "mapGroup",
      position: { x: group.x, y: group.y },
      data: { ...group },
      style: { width: group.width, height: group.height },
      zIndex: 0,
      ...fixed,
    }));
    const tiers: TierNode[] = layout.tiers.map((tier) => ({ id: tier.id, type: "mapTier", position: { x: tier.x, y: tier.y }, data: { ...tier }, zIndex: 1, ...fixed }));
    const devices: InfraDeviceNodeType[] = snapshot.nodes.map((node) => ({
      id: node.id,
      type: "infraDevice",
      position: layout.positions.get(node.id) ?? { x: 0, y: 0 },
      data: { ...node },
      selected: node.id === selectedId,
      draggable: false,
      zIndex: 2,
    }));
    return [...groups, ...tiers, ...devices];
  }, [layout, snapshot.nodes, selectedId]);

  const edges: Edge[] = useMemo(
    () =>
      snapshot.edges.map((edge) => ({
        id: edge.id,
        source: edge.from,
        target: edge.to,
        type: "smoothstep",
        zIndex: 1,
        label: `${EDGE_LABEL[edge.type] ?? edge.type.toLowerCase()}${edge.kind === "INFERRED" ? " (inferred)" : ""}`,
        labelStyle: { fill: "var(--color-faint)", fontSize: 10 },
        labelBgStyle: { fill: "var(--color-canvas)", fillOpacity: 0.85 },
        // Solid: something TRACE read from a system that knows. Dashed: something TRACE or a person concluded.
        style: edge.kind === "INFERRED" ? { strokeDasharray: "4 4", stroke: "var(--color-faint)" } : { stroke: "var(--color-accent)" },
      })),
    [snapshot.edges],
  );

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
          onNodeClick={(_, node) => {
            if (node.type === "infraDevice") onSelect(node.id);
          }}
          fitView
          fitViewOptions={{ padding: 0.12, maxZoom: 1.1, minZoom: 0.35 }}
          minZoom={0.25}
          nodesConnectable={false}
          colorMode="dark"
          proOptions={{ hideAttribution: true }}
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
