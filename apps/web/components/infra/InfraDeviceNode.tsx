import { Handle, Position, useConnection, type Node, type NodeProps } from "@xyflow/react";
import { ChevronDown, ChevronRight } from "lucide-react";
import { KIND_ICON, KIND_LABEL, ONLINE } from "@/lib/device-kinds";
import { NODE_HEIGHT, NODE_WIDTH, type MapBranch } from "@/lib/infra-layout";
import type { InfraTopologyNode } from "@/lib/infra-types";

const STATUS_DOT: Record<string, string> = { ONLINE: "bg-ok", OFFLINE: "bg-danger", UNKNOWN: "bg-faint" };

interface InfraDeviceNodeData extends InfraTopologyNode {
  /** Whether the person looking may arrange the map: move devices and draw connections. */
  canEdit?: boolean;
  /** What hangs off this device, when something does. */
  branch?: MapBranch;
  onToggleBranch?: (id: string) => void;
  [key: string]: unknown;
}

export type InfraDeviceNodeType = Node<InfraDeviceNodeData, "infraDevice">;

/**
 * One device on the map: what it is (icon and kind), what it is called,
 * where it is, and how it stands. A device TRACE only knows about —
 * found, not yet managed — is drawn with a dashed outline, so that what
 * is under management can be told from what is merely there.
 *
 * Lines arrive at the left edge and leave from the right. For someone
 * who may arrange the map, a dot appears on the right edge on hover:
 * dragging it onto another device says "that one hangs off this one".
 * While a line is being dragged, the whole of every other card is where
 * it can be dropped — nobody should have to hit a six-pixel target.
 */
export function InfraDeviceNode({ id, data, selected }: NodeProps<InfraDeviceNodeType>) {
  const connection = useConnection();
  const isDropTarget = connection.inProgress && connection.fromNode.id !== id;
  const Icon = KIND_ICON[data.category] ?? KIND_ICON.UNKNOWN;
  const managed = data.enrollmentStatus === "ENROLLED";
  const offline = data.onlineState === "OFFLINE";
  const state = ONLINE[data.onlineState]?.label ?? "Not checked";
  const branch = data.branch;
  return (
    <div
      style={{ width: NODE_WIDTH, height: NODE_HEIGHT }}
      title={`${data.name} — ${KIND_LABEL[data.category] ?? data.category}${data.address ? ` · ${data.address}` : ""} · ${state}${managed ? "" : " · not managed yet"}`}
      className={`group relative flex items-center gap-2.5 rounded-lg border px-2.5 text-xs shadow-sm transition-colors ${
        selected ? "border-accent bg-raised ring-2 ring-accent/40" : offline ? "border-danger/60 bg-panel" : managed ? "border-line-strong bg-panel" : "border-dashed border-line-strong bg-canvas"
      } ${isDropTarget ? "ring-2 ring-accent/60" : ""}`}
    >
      <Handle
        type="target"
        position={Position.Left}
        isConnectableStart={false}
        className={isDropTarget ? "!top-0 !left-0 !h-full !w-full !transform-none !rounded-lg !border-0 !bg-transparent" : "!pointer-events-none !opacity-0"}
      />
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
      {branch ? (
        <button
          type="button"
          // Not a drag handle, and not a click on the device: it only folds the branch.
          className="nodrag nopan absolute -bottom-2.5 right-3 flex h-5 items-center gap-0.5 rounded-full border border-line-strong bg-raised px-1.5 text-2xs font-medium text-muted hover:text-fg"
          aria-expanded={!branch.collapsed}
          aria-label={branch.collapsed ? `Show the ${branch.hiddenCount} ${branch.hiddenCount === 1 ? "device" : "devices"} under ${data.name}` : `Hide what is under ${data.name}`}
          onClick={(event) => {
            event.stopPropagation();
            data.onToggleBranch?.(id);
          }}
        >
          {branch.collapsed ? <ChevronRight className="size-3" aria-hidden /> : <ChevronDown className="size-3" aria-hidden />}
          {branch.collapsed ? `+${branch.hiddenCount}` : branch.childCount}
        </button>
      ) : null}
      <Handle
        type="source"
        position={Position.Right}
        isConnectable={Boolean(data.canEdit)}
        title={data.canEdit ? "Drag onto another device to say it hangs off this one" : undefined}
        className={data.canEdit ? "!size-3 !border-2 !border-canvas !bg-accent !opacity-0 transition-opacity group-hover:!opacity-100" : "!pointer-events-none !opacity-0"}
      />
    </div>
  );
}
