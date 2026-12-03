"use client";

import { ArrowRight, Radar } from "lucide-react";
import { useEffect, useState } from "react";
import { infraApi } from "@/lib/infra-api";
import type { AuditEntry, InfraDashboardSummary, InfraDeviceCategory, InfraDeviceSummary, InfraEnvironment, SapPending } from "@/lib/infra-types";
import { KIND_ICON, KIND_LABEL, describeActor, formatBytes, timeAgo } from "@/lib/device-kinds";
import { Badge, Button, EmptyState, PageHeader, Panel, Section, StatusDot } from "@/components/ui";
import { useAccess } from "./access";
import type { ShellView } from "./Sidebar";

interface OverviewViewProps {
  environment: InfraEnvironment;
  summary: InfraDashboardSummary;
  devices: InfraDeviceSummary[];
  pending: SapPending | null;
  approvalsWaiting: number;
  onOpenDiscovery: () => void;
  onSelectDevice: (id: string) => void;
  onNavigate: (view: ShellView) => void;
}

const SAP_STATUS: Record<string, { label: string; tone: "danger" | "accent" | "neutral" | "ok" }> = {
  blocked: { label: "Blocked", tone: "danger" },
  "needs-input": { label: "Needs you", tone: "accent" },
  "needs-action": { label: "One click", tone: "neutral" },
  ready: { label: "Managed", tone: "ok" },
};

/**
 * The first thing seen: is anything waiting on a person, is anything
 * down, and what is here. In that order — the page answers "do I need
 * to do something?" before it describes anything.
 */
export function OverviewView({ environment, summary, devices, pending, approvalsWaiting, onOpenDiscovery, onSelectDevice, onNavigate }: OverviewViewProps) {
  const { can, me } = useAccess();
  const [activity, setActivity] = useState<AuditEntry[] | null>(null);
  const canReadRecord = can("audit.read");

  useEffect(() => {
    if (!canReadRecord) return;
    let current = true;
    infraApi.listAuditLog(environment.id, 8).then((entries) => current && setActivity(entries)).catch(() => current && setActivity([]));
    return () => {
      current = false;
    };
  }, [environment.id, canReadRecord]);

  if (devices.length === 0) {
    return (
      <div className="flex h-full flex-col">
        <PageHeader title="Overview" description={environment.name} />
        <EmptyState
          className="flex-1"
          icon={<Radar className="size-8" strokeWidth={1.25} aria-hidden />}
          title="Nothing here yet"
          action={can("discovery.run") ? <Button variant="primary" icon={<Radar className="size-4" aria-hidden />} onClick={onOpenDiscovery}>Discover devices</Button> : undefined}
        >
          {can("discovery.run")
            ? "TRACE looks at a network you have authorized, tells you what it finds and how sure it is, and adds only what you choose. Nothing is signed in to until you say so."
            : "No devices have been added to this environment yet."}
        </EmptyState>
      </div>
    );
  }

  const offline = devices.filter((device) => device.onlineState === "OFFLINE");
  const waiting = pending?.pending ?? [];
  const managed = pending ? pending.ready : devices.filter((device) => device.enrollmentStatus === "ENROLLED").length;
  const kinds = [...devices.reduce((counts, device) => counts.set(device.category, (counts.get(device.category) ?? 0) + 1), new Map<InfraDeviceCategory, number>())].sort((a, b) => b[1] - a[1]);
  const nothingWaiting = waiting.length === 0 && approvalsWaiting === 0 && offline.length === 0;

  return (
    <div className="flex h-full flex-col">
      <PageHeader
        title="Overview"
        description={environment.name}
        actions={can("discovery.run") ? <Button icon={<Radar className="size-4" aria-hidden />} onClick={onOpenDiscovery}>Discover devices</Button> : undefined}
      />
      <div className="flex-1 space-y-7 overflow-y-auto p-5">
        {/* How things stand, as two pictures: what answers, and how much of it TRACE can actually work on. */}
        <dl className="grid gap-4 lg:grid-cols-3" aria-label="Summary">
          <Panel className="p-4 lg:col-span-2">
            <div className="flex items-baseline justify-between">
              <div>
                <dt className="text-xs text-faint">Devices</dt>
                <dd className="tabular text-3xl leading-tight font-semibold text-fg">{summary.totalDevices}</dd>
              </div>
              <p className="text-2xs text-faint">as of each device&apos;s last check</p>
            </div>
            <StatusBar online={summary.onlineDevices} offline={summary.offlineDevices} unknown={Math.max(0, summary.totalDevices - summary.onlineDevices - summary.offlineDevices)} />
            <div className="mt-3 grid grid-cols-3 gap-3">
              <Stat label="Online" value={summary.onlineDevices} tone={summary.onlineDevices > 0 ? "ok" : undefined} dot="bg-ok" />
              <Stat label="Offline" value={summary.offlineDevices} tone={summary.offlineDevices > 0 ? "danger" : undefined} dot="bg-danger" />
              <Stat label="Not checked" value={Math.max(0, summary.totalDevices - summary.onlineDevices - summary.offlineDevices)} dot="bg-faint" />
            </div>
          </Panel>
          <Panel className="flex items-center gap-4 p-4">
            <Coverage managed={managed} total={devices.length} />
            <div className="min-w-0">
              <dt className="text-xs text-faint">Managed</dt>
              <dd className="tabular text-xl font-semibold text-fg">
                {managed} of {devices.length}
              </dd>
              <p className="mt-0.5 text-2xs text-faint">TRACE can sign in and act</p>
              {managed < devices.length && (
                <Button variant="ghost" size="sm" className="mt-1.5 -ml-2" onClick={() => onNavigate("attention")}>
                  What the rest need <ArrowRight className="size-3.5" aria-hidden />
                </Button>
              )}
            </div>
          </Panel>
        </dl>

        <Section
          title="Needs attention"
          actions={waiting.length + approvalsWaiting > 0 ? <Button variant="ghost" size="sm" onClick={() => onNavigate("attention")}>Open Attention <ArrowRight className="size-3.5" aria-hidden /></Button> : undefined}
        >
          {nothingWaiting ? (
            <Panel className="px-4 py-3 text-xs text-muted">Nothing is waiting on you, and nothing is reported down.</Panel>
          ) : (
            <Panel className="divide-y divide-line">
              {approvalsWaiting > 0 && (
                <Row onOpen={() => onNavigate("attention")} title={`${approvalsWaiting} proposed action${approvalsWaiting === 1 ? "" : "s"} awaiting a decision`} detail="An AI or another program proposed something. Nothing runs until a person approves it." badge={<Badge tone="accent">Decide</Badge>} />
              )}
              {offline.map((device) => (
                <Row key={device.id} onOpen={() => onSelectDevice(device.id)} title={device.name} detail={`Did not answer its last health check${device.lastContactAt ? ` — last reached ${timeAgo(device.lastContactAt)}` : ""}.`} badge={<Badge tone="danger">Offline</Badge>} />
              ))}
              {waiting.slice(0, 6).map((step) => (
                <Row key={step.deviceId} onOpen={() => onSelectDevice(step.deviceId)} title={step.deviceName} detail={step.summary} badge={<Badge tone={SAP_STATUS[step.status]?.tone ?? "neutral"}>{SAP_STATUS[step.status]?.label ?? step.status}</Badge>} />
              ))}
              {waiting.length > 6 && <p className="px-4 py-2 text-xs text-faint">and {waiting.length - 6} more in Attention.</p>}
            </Panel>
          )}
        </Section>

        <div className="grid gap-7 lg:grid-cols-2">
          <Section title="What is here" actions={<Button variant="ghost" size="sm" onClick={() => onNavigate("devices")}>All infrastructure <ArrowRight className="size-3.5" aria-hidden /></Button>}>
            <Panel className="divide-y divide-line">
              {kinds.map(([category, count]) => {
                const Icon = KIND_ICON[category] ?? KIND_ICON.UNKNOWN;
                return (
                  <div key={category} className="relative flex h-9 items-center gap-2.5 px-4 text-xs">
                    {/* How much of what is here is this kind, as a faint bar behind the row. */}
                    <span className="absolute inset-y-1 left-0 rounded-r bg-accent/10" style={{ width: `${Math.round((count / devices.length) * 100)}%` }} aria-hidden />
                    <Icon className="relative size-3.5 shrink-0 text-muted" aria-hidden />
                    <span className="relative flex-1 text-muted">{KIND_LABEL[category] ?? category}</span>
                    <span className="tabular relative text-fg">{count}</span>
                  </div>
                );
              })}
            </Panel>
            {(summary.aggregateMemory.hostsReporting > 0 || summary.aggregateStorage.hostsReporting > 0) && (
              <Panel className="divide-y divide-line">
                {summary.aggregateMemory.hostsReporting > 0 && <Capacity label="Memory" used={summary.aggregateMemory.usedBytes} total={summary.aggregateMemory.totalBytes} hosts={summary.aggregateMemory.hostsReporting} />}
                {summary.aggregateStorage.hostsReporting > 0 && <Capacity label="Storage" used={summary.aggregateStorage.usedBytes} total={summary.aggregateStorage.totalBytes} hosts={summary.aggregateStorage.hostsReporting} />}
              </Panel>
            )}
          </Section>

          {canReadRecord && (
            <Section title="Recent activity" actions={<Button variant="ghost" size="sm" onClick={() => onNavigate("activity")}>All activity <ArrowRight className="size-3.5" aria-hidden /></Button>}>
              <Panel className="divide-y divide-line">
                {activity === null ? (
                  <p className="px-4 py-3 text-xs text-faint">Loading…</p>
                ) : activity.length === 0 ? (
                  <p className="px-4 py-3 text-xs text-faint">Nothing has been recorded in this environment yet.</p>
                ) : (
                  activity.map((entry) => (
                    <div key={entry.id} className="flex min-h-9 items-center gap-3 px-4 py-1.5 text-xs">
                      <StatusDot tone={entry.outcome === "success" ? "ok" : entry.outcome === "denied" ? "warn" : "danger"} className="shrink-0">
                        <span className="sr-only">{entry.outcome}</span>
                      </StatusDot>
                      <span className="min-w-0 flex-1 truncate font-mono text-2xs text-muted">{entry.action}</span>
                      <span className="shrink-0 text-faint">{describeActor(entry.actor, me?.actor)}</span>
                      <span className="tabular w-24 shrink-0 text-right text-faint">{timeAgo(entry.createdAt)}</span>
                    </div>
                  ))
                )}
              </Panel>
            </Section>
          )}
        </div>
      </div>
    </div>
  );
}

function Stat({ label, value, tone, dot }: { label: string; value: string | number; tone?: "ok" | "danger"; dot: string }) {
  return (
    <div>
      <dt className="flex items-center gap-1.5 text-xs text-faint">
        <span className={`size-2 rounded-full ${dot}`} aria-hidden />
        {label}
      </dt>
      <dd className={`tabular mt-0.5 text-xl font-semibold ${tone === "ok" ? "text-ok" : tone === "danger" ? "text-danger" : "text-fg"}`}>{value}</dd>
    </div>
  );
}

/** What answers, what does not, and what has not been asked — as proportions of one bar. */
function StatusBar({ online, offline, unknown }: { online: number; offline: number; unknown: number }) {
  const total = online + offline + unknown;
  const part = (count: number) => `${total > 0 ? (count / total) * 100 : 0}%`;
  return (
    <div className="mt-3 flex h-2.5 gap-0.5 overflow-hidden rounded-full bg-raised-strong" role="img" aria-label={`${online} online, ${offline} offline, ${unknown} not checked`}>
      {online > 0 && <span className="bg-ok" style={{ width: part(online) }} />}
      {offline > 0 && <span className="bg-danger" style={{ width: part(offline) }} />}
      {unknown > 0 && <span className="bg-faint/60" style={{ width: part(unknown) }} />}
    </div>
  );
}

/** How much of what is here TRACE can work on, as a ring. */
function Coverage({ managed, total }: { managed: number; total: number }) {
  const percent = total > 0 ? Math.round((managed / total) * 100) : 0;
  const radius = 26;
  const around = 2 * Math.PI * radius;
  return (
    <svg viewBox="0 0 64 64" className="size-20 shrink-0" role="img" aria-label={`${percent}% of devices are managed`}>
      <circle cx="32" cy="32" r={radius} fill="none" strokeWidth="6" className="stroke-raised-strong" />
      {/* Nothing managed draws nothing: a rounded line of no length is still a dot. */}
      {percent > 0 ? (
        <circle cx="32" cy="32" r={radius} fill="none" strokeWidth="6" strokeLinecap="round" className={percent === 100 ? "stroke-ok" : "stroke-accent"} strokeDasharray={`${(percent / 100) * around} ${around}`} transform="rotate(-90 32 32)" />
      ) : null}
      <text x="32" y="36" textAnchor="middle" className="fill-fg text-[13px] font-semibold">
        {percent}%
      </text>
    </svg>
  );
}

function Row({ title, detail, badge, onOpen }: { title: string; detail: string; badge: React.ReactNode; onOpen: () => void }) {
  return (
    <button onClick={onOpen} className="flex w-full items-center gap-3 px-4 py-2.5 text-left transition-colors hover:bg-raised">
      <span className="min-w-0 flex-1">
        <span className="block truncate text-sm font-medium text-fg">{title}</span>
        <span className="block truncate text-xs text-faint">{detail}</span>
      </span>
      {badge}
    </button>
  );
}

function Capacity({ label, used, total, hosts }: { label: string; used: number; total: number; hosts: number }) {
  const percent = total > 0 ? Math.min(100, Math.round((used / total) * 100)) : 0;
  return (
    <div className="px-4 py-2.5 text-xs">
      <div className="flex items-baseline justify-between">
        <span className="text-muted">{label}</span>
        <span className="tabular text-fg">{formatBytes(used)} <span className="text-faint">of {formatBytes(total)}</span></span>
      </div>
      <div className="mt-1.5 h-1 overflow-hidden rounded-full bg-raised-strong" role="progressbar" aria-valuenow={percent} aria-valuemin={0} aria-valuemax={100} aria-label={`${label} in use`}>
        <div className={`h-full rounded-full ${percent >= 90 ? "bg-danger" : percent >= 75 ? "bg-warn" : "bg-accent"}`} style={{ width: `${percent}%` }} />
      </div>
      <p className="mt-1 text-2xs text-faint">{hosts} host{hosts === 1 ? "" : "s"} reporting</p>
    </div>
  );
}
