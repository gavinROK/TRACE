import type { ReactNode } from "react";
import type { ActivityLevel, NodeKind } from "@/lib/types";

const ACTIVITY_OPTIONS: { value: ActivityLevel | "all"; label: string }[] = [
  { value: "all", label: "All" },
  { value: "high", label: "High" },
  { value: "medium", label: "Medium" },
  { value: "low", label: "Low" },
];

const METRIC_OPTIONS: { value: NodeKind; label: string }[] = [
  { value: "github", label: "GitHub" },
  { value: "apiUsage", label: "API Usage" },
  { value: "security", label: "Security" },
];

interface FilterBarProps {
  activityFilter: ActivityLevel | "all";
  onActivityFilterChange: (value: ActivityLevel | "all") => void;
  hiddenMetricKinds: Set<NodeKind>;
  onToggleMetricKind: (kind: NodeKind) => void;
  onExpandAll: () => void;
  onCollapseAll: () => void;
  onExportJsonCanvas: () => void;
  /** Omitted entirely in demo mode — there's no backend to connect to. */
  onConnectGithub?: () => void;
  /** Omitted entirely in demo mode — there's no backend to enroll into. */
  onEnrollDevice?: () => void;
}

export function FilterBar({
  activityFilter,
  onActivityFilterChange,
  hiddenMetricKinds,
  onToggleMetricKind,
  onExpandAll,
  onCollapseAll,
  onExportJsonCanvas,
  onConnectGithub,
  onEnrollDevice,
}: FilterBarProps) {
  return (
    <div className="flex flex-wrap items-center gap-4 border-b border-line bg-canvas px-4 py-2.5">
      <FilterGroup label="Activity">
        {ACTIVITY_OPTIONS.map((option) => (
          <button
            key={option.value}
            type="button"
            onClick={() => onActivityFilterChange(option.value)}
            className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${
              activityFilter === option.value
                ? "bg-accent text-canvas"
                : "bg-panel text-muted hover:bg-raised"
            }`}
          >
            {option.label}
          </button>
        ))}
      </FilterGroup>

      <FilterGroup label="Show">
        {METRIC_OPTIONS.map((option) => {
          const isVisible = !hiddenMetricKinds.has(option.value);
          return (
            <button
              key={option.value}
              type="button"
              onClick={() => onToggleMetricKind(option.value)}
              className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${
                isVisible
                  ? "bg-raised text-fg"
                  : "bg-panel text-faint line-through"
              }`}
            >
              {option.label}
            </button>
          );
        })}
      </FilterGroup>

      <div className="ml-auto flex items-center gap-2">
        {onConnectGithub && (
          <button
            type="button"
            onClick={onConnectGithub}
            className="rounded-md bg-fg px-2.5 py-1 text-xs font-semibold text-canvas hover:bg-fg"
          >
            Connect GitHub
          </button>
        )}
        {onEnrollDevice && (
          <button
            type="button"
            onClick={onEnrollDevice}
            className="rounded-md bg-fg px-2.5 py-1 text-xs font-semibold text-canvas hover:bg-fg"
          >
            Enroll Device
          </button>
        )}
        <button
          type="button"
          onClick={onExpandAll}
          className="rounded-md bg-panel px-2.5 py-1 text-xs font-medium text-muted hover:bg-raised"
        >
          Expand all
        </button>
        <button
          type="button"
          onClick={onCollapseAll}
          className="rounded-md bg-panel px-2.5 py-1 text-xs font-medium text-muted hover:bg-raised"
        >
          Collapse all
        </button>
        <button
          type="button"
          onClick={onExportJsonCanvas}
          className="rounded-md border border-line-strong px-2.5 py-1 text-xs font-medium text-muted hover:bg-raised"
        >
          Export JSON Canvas
        </button>
      </div>
    </div>
  );
}

function FilterGroup({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex items-center gap-1.5">
      <span className="text-xs text-faint">{label}</span>
      <div className="flex items-center gap-1">{children}</div>
    </div>
  );
}
