"use client";

import { Handle, Position, type Node, type NodeProps } from "@xyflow/react";
import type { ActivityLevel, DevicePostureStatus, OrgEntity } from "@/lib/types";
import {
  ApiUsageIcon,
  ChevronIcon,
  DepartmentIcon,
  DeviceIcon,
  GithubIcon,
  OrganizationIcon,
  SecurityIcon,
} from "@/components/icons";

export interface EntityNodeData {
  entity: OrgEntity;
  canExpand: boolean;
  isCollapsed: boolean;
  isSelected: boolean;
  onToggleCollapse: (id: string) => void;
  onSelect: (id: string) => void;
  [key: string]: unknown;
}

export type EntityNode = Node<EntityNodeData, "entity">;

const ACTIVITY_DOT: Record<ActivityLevel, string> = {
  high: "bg-ok",
  medium: "bg-warn",
  low: "bg-faint",
};

const SEVERITY_TEXT: Record<ActivityLevel, string> = {
  high: "text-danger",
  medium: "text-warn",
  low: "text-muted",
};

const POSTURE_TEXT: Record<DevicePostureStatus, string> = {
  HEALTHY: "text-ok",
  AT_RISK: "text-warn",
  CRITICAL: "text-danger",
  UNKNOWN: "text-faint",
};

export function EntityNode({ data }: NodeProps<EntityNode>) {
  const { entity, canExpand, isCollapsed, isSelected, onToggleCollapse, onSelect } = data;

  const isLeafMetric =
    entity.kind === "github" ||
    entity.kind === "apiUsage" ||
    entity.kind === "security" ||
    entity.kind === "repository" ||
    entity.kind === "apiUsageDashboard" ||
    entity.kind === "securityAlertsGroup" ||
    entity.kind === "device";

  return (
    <div
      data-testid={`node-${entity.id}`}
      className={`group w-[220px] rounded-lg border px-3 py-2.5 shadow-lg backdrop-blur-sm transition-colors cursor-pointer ${
        isSelected
          ? "border-accent bg-raised/90 ring-1 ring-accent/50"
          : "border-line-strong bg-panel/90 hover:border-faint"
      }`}
      onClick={() => onSelect(entity.id)}
    >
      {entity.parentId !== null && (
        <Handle type="target" position={Position.Top} className="!bg-faint" />
      )}
      {(canExpand || !isLeafMetric) && (
        <Handle type="source" position={Position.Bottom} className="!bg-faint" />
      )}

      <div className="flex items-start gap-2">
        <NodeIcon entity={entity} />
        <div className="min-w-0 flex-1">
          <div className="truncate text-sm font-semibold text-fg">{entity.label}</div>
          <NodeSubtitle entity={entity} />
        </div>
        {canExpand && (
          <button
            type="button"
            aria-label={isCollapsed ? "Expand" : "Collapse"}
            data-testid={`node-toggle-${entity.id}`}
            onClick={(event) => {
              event.stopPropagation();
              onToggleCollapse(entity.id);
            }}
            className="rounded p-0.5 text-muted hover:bg-raised-strong hover:text-fg"
          >
            <ChevronIcon
              className={`h-4 w-4 transition-transform ${isCollapsed ? "" : "rotate-90"}`}
            />
          </button>
        )}
      </div>

      <NodeMetrics entity={entity} />
    </div>
  );
}

function NodeIcon({ entity }: { entity: OrgEntity }) {
  const className = "h-4 w-4 flex-shrink-0 mt-0.5 text-muted";
  switch (entity.kind) {
    case "organization":
      return <OrganizationIcon className={className} />;
    case "department":
      return <DepartmentIcon className={className} />;
    case "developer":
      return (
        <div className="flex h-7 w-7 flex-shrink-0 items-center justify-center rounded-full bg-raised-strong text-2xs font-semibold text-fg">
          {entity.initials}
        </div>
      );
    case "github":
      return <GithubIcon className={className} />;
    case "apiUsage":
      return <ApiUsageIcon className={className} />;
    case "security":
      return <SecurityIcon className={className} />;
    case "repositoryGroup":
      return <DepartmentIcon className={className} />;
    case "repository":
      return <GithubIcon className={className} />;
    case "apiUsageDashboard":
      return <ApiUsageIcon className={className} />;
    case "securityAlertsGroup":
      return <SecurityIcon className={className} />;
    case "deviceGroup":
      return <DepartmentIcon className={className} />;
    case "device":
      return <DeviceIcon className={className} />;
  }
}

function NodeSubtitle({ entity }: { entity: OrgEntity }) {
  if (entity.kind === "developer") {
    return (
      <div className="flex items-center gap-1.5 text-xs text-muted">
        <span className={`h-1.5 w-1.5 rounded-full ${ACTIVITY_DOT[entity.activity]}`} />
        {entity.role}
      </div>
    );
  }
  if (
    entity.kind === "organization" ||
    entity.kind === "department" ||
    entity.kind === "repositoryGroup" ||
    entity.kind === "deviceGroup"
  ) {
    return <div className="truncate text-xs text-muted">{entity.description}</div>;
  }
  if (entity.kind === "repository") {
    return <div className="truncate text-xs text-muted">{entity.fullName}</div>;
  }
  if (entity.kind === "device") {
    const assignedTo = entity.ownerName ?? entity.departmentName ?? "Unassigned";
    return (
      <div className="truncate text-xs text-muted">
        {entity.operatingSystem} {entity.osVersion} · {assignedTo}
      </div>
    );
  }
  return null;
}

function NodeMetrics({ entity }: { entity: OrgEntity }) {
  switch (entity.kind) {
    case "developer":
      return (
        <div className="mt-2 flex gap-3 text-xs text-muted">
          <span>{entity.commitsThisWeek} commits</span>
          <span>{entity.openPullRequests} open PRs</span>
        </div>
      );
    case "github":
      return (
        <div className="mt-2 flex gap-3 text-xs text-muted">
          <span>{entity.repositories} repos</span>
          <span>{entity.commitsThisWeek} commits</span>
        </div>
      );
    case "apiUsage":
      return (
        <div className="mt-2 flex gap-3 text-xs text-muted">
          <span>{entity.requestsToday.toLocaleString()} req/day</span>
          <span>{entity.errorRatePercent}% errors</span>
        </div>
      );
    case "security":
      return (
        <div className={`mt-2 text-xs font-medium ${SEVERITY_TEXT[entity.severity]}`}>
          {entity.openAlerts} open alert{entity.openAlerts === 1 ? "" : "s"}
        </div>
      );
    case "repository":
      return (
        <div className="mt-2 flex gap-3 text-xs text-muted">
          <span>{entity.commitCount} commits</span>
          <span>{entity.openPullRequestCount} open PRs</span>
        </div>
      );
    case "apiUsageDashboard":
      return (
        <div className="mt-2 flex gap-3 text-xs text-muted">
          <span>{entity.requestCount.toLocaleString()} requests</span>
          <span>{entity.providerCount} providers</span>
        </div>
      );
    case "securityAlertsGroup":
      return (
        <div
          className={`mt-2 text-xs font-medium ${entity.openCount > 0 ? "text-danger" : "text-muted"}`}
        >
          {entity.openCount} open alert{entity.openCount === 1 ? "" : "s"}
        </div>
      );
    case "device":
      return (
        <div className={`mt-2 text-xs font-medium ${POSTURE_TEXT[entity.posture.status]}`}>
          {entity.posture.status === "UNKNOWN" ? "Posture unknown" : entity.posture.status.replace("_", " ")}
        </div>
      );
    default:
      return null;
  }
}
