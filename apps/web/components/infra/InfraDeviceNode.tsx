import { Handle, Position, type Node, type NodeProps } from "@xyflow/react";
import { KIND_LABEL } from "@/lib/device-kinds";
import type { InfraTopologyNode } from "@/lib/infra-types";

const STATUS_COLOR: Record<string, string> = {
  ONLINE: "bg-ok",
  OFFLINE: "bg-danger",
  UNKNOWN: "bg-faint",
};

interface InfraDeviceNodeData extends InfraTopologyNode {
  [key: string]: unknown;
}

export type InfraDeviceNodeType = Node<InfraDeviceNodeData, "infraDevice">;

export function InfraDeviceNode({ data, selected }: NodeProps<InfraDeviceNodeType>) {
  return (
    <div
      className={`rounded-lg border px-3 py-2 text-xs shadow-md ${
        selected ? "border-accent bg-raised" : "border-line-strong bg-panel"
      }`}
    >
      <Handle type="target" position={Position.Top} className="!bg-line-strong" />
      <div className="flex items-center gap-2">
        <span className={`h-2 w-2 shrink-0 rounded-full ${STATUS_COLOR[data.onlineState] ?? "bg-faint"}`} />
        <span className="font-medium text-fg">{data.name}</span>
      </div>
      <div className="mt-0.5 text-2xs text-faint">{KIND_LABEL[data.category] ?? data.category}</div>
      <Handle type="source" position={Position.Bottom} className="!bg-line-strong" />
    </div>
  );
}
