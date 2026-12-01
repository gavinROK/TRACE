"use client";

import { useMemo } from "react";
import { Background, Controls, MiniMap, ReactFlow, ReactFlowProvider, type Edge } from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import type { InfraTopologySnapshot } from "@/lib/infra-types";
import { layoutInfraTopology } from "@/lib/infra-layout";
import { InfraDeviceNode, type InfraDeviceNodeType } from "./InfraDeviceNode";

const nodeTypes = { infraDevice: InfraDeviceNode };
const EDGE_LABEL: Record<string, string> = { HOSTS: "hosts", CONNECTED_TO: "connected to", DEPENDS_ON: "depends on" };

interface InfraTopologyGraphProps {
  snapshot: InfraTopologySnapshot;
  selectedId: string | null;
  onSelect: (id: string) => void;
}

function InfraTopologyGraphInner({ snapshot, selectedId, onSelect }: InfraTopologyGraphProps) {
  const positions = useMemo(() => layoutInfraTopology(snapshot.nodes), [snapshot.nodes]);

  const nodes: InfraDeviceNodeType[] = useMemo(
    () =>
      snapshot.nodes.map((node) => ({
        id: node.id,
        type: "infraDevice",
        position: positions.get(node.id) ?? { x: 0, y: 0 },
        data: { ...node },
        selected: node.id === selectedId,
      })),
    [snapshot.nodes, positions, selectedId],
  );

  const edges: Edge[] = useMemo(
    () =>
      snapshot.edges.map((edge) => ({
        id: edge.id,
        source: edge.from,
        target: edge.to,
        label: `${EDGE_LABEL[edge.type] ?? edge.type.toLowerCase()}${edge.kind === "INFERRED" ? " (inferred)" : ""}`,
        // Solid: something TRACE read from a system that knows. Dashed: something TRACE or a person concluded.
        style: edge.kind === "INFERRED" ? { strokeDasharray: "4 4", stroke: "var(--color-faint)" } : { stroke: "var(--color-accent)" },
      })),
    [snapshot.edges],
  );

  if (snapshot.nodes.length === 0) {
    return (
      <div className="flex h-full items-center justify-center text-sm text-faint">
        No devices in this environment yet. Enroll one to get started.
      </div>
    );
  }

  return (
    <ReactFlow
      nodes={nodes}
      edges={edges}
      nodeTypes={nodeTypes}
      onNodeClick={(_, node) => onSelect(node.id)}
      fitView
      fitViewOptions={{ padding: 0.2, maxZoom: 1.25 }}
      colorMode="dark"
      proOptions={{ hideAttribution: true }}
    >
      <Background color="var(--color-line)" />
      <Controls showInteractive={false} />
      <MiniMap pannable zoomable />
    </ReactFlow>
  );
}

export function InfraTopologyGraph(props: InfraTopologyGraphProps) {
  return (
    <ReactFlowProvider>
      <InfraTopologyGraphInner {...props} />
    </ReactFlowProvider>
  );
}
