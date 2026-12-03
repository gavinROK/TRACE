import { Handle, Position, type Node, type NodeProps } from "@xyflow/react";
import { KIND_ICON, KIND_LABEL, ONLINE } from "@/lib/device-kinds";
import { NODE_HEIGHT, NODE_WIDTH } from "@/lib/infra-layout";
import type { InfraTopologyNode } from "@/lib/infra-types";

const STATUS_DOT: Record<string, string> = { ONLINE: "bg-ok", OFFLINE: "bg-danger", UNKNOWN: "bg-faint" };

interface InfraDeviceNodeData extends InfraTopologyNode {
  [key: string]: unknown;
}

export type InfraDeviceNodeType = Node<InfraDeviceNodeData, "infraDevice">;

/**
 * One device on the map: what it is (icon and kind), what it is called,
 * where it is, and how it stands. The points where lines attach are kept
 * but not drawn: a dot on every card says "connect me", and nothing here
 * is connected by hand. A device TRACE only knows about —
 * found, not yet managed — is drawn with a dashed outline, so that what
 * is under management can be told from what is merely there.
 */
export function InfraDeviceNode({ data, selected }: NodeProps<InfraDeviceNodeType>) {
  const Icon = KIND_ICON[data.category] ?? KIND_ICON.UNKNOWN;
  const managed = data.enrollmentStatus === "ENROLLED";
  const offline = data.onlineState === "OFFLINE";
  const state = ONLINE[data.onlineState]?.label ?? "Not checked";
  return (
    <div
      style={{ width: NODE_WIDTH, height: NODE_HEIGHT }}
      title={`${data.name} — ${KIND_LABEL[data.category] ?? data.category}${data.address ? ` · ${data.address}` : ""} · ${state}${managed ? "" : " · not managed yet"}`}
      className={`flex items-center gap-2.5 rounded-lg border px-2.5 text-xs shadow-sm transition-colors ${
        selected ? "border-accent bg-raised ring-2 ring-accent/40" : offline ? "border-danger/60 bg-panel" : managed ? "border-line-strong bg-panel" : "border-dashed border-line-strong bg-canvas"
      }`}
    >
      <Handle type="target" position={Position.Top} isConnectable={false} className="!pointer-events-none !opacity-0" />
      <span className={`flex size-9 shrink-0 items-center justify-center rounded-md ${managed ? "bg-accent/15 text-accent" : "bg-raised text-muted"}`}>
        <Icon className="size-4.5" aria-hidden />
      </span>
      <span className="min-w-0 flex-1">
        <span className="flex items-center gap-1.5">
          <span className={`size-2 shrink-0 rounded-full ${STATUS_DOT[data.onlineState] ?? "bg-faint"}`} aria-label={state} />
          <span className="truncate font-medium text-fg">{data.name}</span>
        </span>
        <span className="block truncate text-2xs leading-tight text-faint">{KIND_LABEL[data.category] ?? data.category}</span>
        {/* On a line of its own: an address cut short is an address nobody can use. */}
        {data.address && data.address !== data.name ? <span className="block truncate font-mono text-2xs leading-tight text-muted">{data.address}</span> : null}
      </span>
      <Handle type="source" position={Position.Bottom} isConnectable={false} className="!pointer-events-none !opacity-0" />
    </div>
  );
}
