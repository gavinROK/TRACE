"use client";

import { Ellipsis, RefreshCw, SquareTerminal, Trash2, X } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { AccessRoutesPanel } from "@/components/infra/AccessRoutesPanel";
import { CredentialsSection, DeviceEditForm } from "@/components/infra/DeviceForms";
import { IdentityPanel } from "@/components/infra/IdentityPanel";
import { SapCard } from "@/components/infra/SapCard";
import { StoragePanel } from "@/components/infra/StoragePanel";
import { infraApi, InfraApiError } from "@/lib/infra-api";
import type { CredentialEnrollmentSessionSummary, InfraDeviceDetail } from "@/lib/infra-types";
import { KIND_ICON, KIND_LABEL, ONLINE, formatBytes, timeAgo } from "@/lib/device-kinds";
import { Banner, Button, Dialog, Fact, IconButton, Loading, Menu, Section, StatusDot, Tabs } from "@/components/ui";
import { useAccess } from "./access";

interface DeviceRightPanelProps {
  environmentId: string;
  deviceId: string;
  onClose: () => void;
  onOpenConsole: (deviceName: string) => void;
  onChanged: () => void;
}

/**
 * One device, beside the list it came from. The top says what it is
 * and how it is; the tabs go from what a person usually wants to know
 * (Overview) to what they sometimes need to do (Access, Storage) to
 * what they rarely change (Settings).
 */
export function DeviceRightPanel({ environmentId, deviceId, onClose, onOpenConsole, onChanged }: DeviceRightPanelProps) {
  const { can } = useAccess();
  const [device, setDevice] = useState<InfraDeviceDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tab, setTab] = useState("overview");
  const [check, setCheck] = useState<{ ok: boolean; text: string } | null>(null);
  const [checking, setChecking] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [enrollmentSession, setEnrollmentSession] = useState<CredentialEnrollmentSessionSummary | null>(null);
  const mayManageCredentials = can("credential.manage");

  const load = useCallback(() => {
    return infraApi
      .getDevice(environmentId, deviceId)
      .then((next) => {
        setDevice(next);
        setError(null);
      })
      .catch((err: unknown) => setError(err instanceof Error ? err.message : "This device could not be loaded."));
  }, [environmentId, deviceId]);

  const loadEnrollmentSession = useCallback(() => {
    if (!mayManageCredentials) return Promise.resolve();
    return infraApi.getActiveCredentialEnrollmentSession(environmentId, deviceId).then(setEnrollmentSession).catch(() => setEnrollmentSession(null));
  }, [environmentId, deviceId, mayManageCredentials]);

  useEffect(() => {
    void load();
    void loadEnrollmentSession();
  }, [load, loadEnrollmentSession]);

  // While a credential window is open, keep its countdown and state current. Stops when it closes.
  useEffect(() => {
    if (enrollmentSession?.status !== "AUTHORIZED") return;
    const interval = setInterval(loadEnrollmentSession, 5_000);
    return () => clearInterval(interval);
  }, [enrollmentSession?.status, loadEnrollmentSession]);

  async function handleCheck() {
    setChecking(true);
    setCheck(null);
    try {
      const result = await infraApi.checkDeviceHealth(environmentId, deviceId);
      setCheck({ ok: result.onlineState === "ONLINE", text: `${result.onlineState === "ONLINE" ? "It answered" : "It did not answer"} at ${new Date(result.checkedAt).toLocaleTimeString()}${result.detail ? ` — ${result.detail}` : "."}` });
      await load();
      onChanged();
    } catch (err) {
      setCheck({ ok: false, text: err instanceof InfraApiError ? err.message : "The check could not be run." });
    } finally {
      setChecking(false);
    }
  }

  async function handleDelete() {
    await infraApi.deleteDevice(environmentId, deviceId);
    setConfirmingDelete(false);
    onChanged();
    onClose();
  }

  if (error || !device) {
    return (
      <Shell onClose={onClose} title={error ? "Device" : "Loading…"}>
        {error ? <div className="p-4"><Banner tone="danger">{error}</Banner></div> : <Loading />}
      </Shell>
    );
  }

  const Icon = KIND_ICON[device.category] ?? KIND_ICON.UNKNOWN;
  const online = ONLINE[device.onlineState];
  const overSsh = device.managementProtocols.includes("SSH") && device.enrollmentStatus === "ENROLLED";
  const viaVenya = device.managementProtocols.includes("VENYA_AGENT");
  const canOpenTerminal = can("command.execute") && (device.managementProtocols.includes("SSH") || viaVenya);
  const refreshAll = () => {
    void load();
    void loadEnrollmentSession();
    onChanged();
  };

  return (
    <Shell onClose={onClose} title={device.name} label={`Device ${device.name}`}>
      <div className="border-b border-line px-4 pt-3 pb-3">
        <div className="flex items-start gap-3">
          <span className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-md border border-line bg-raised text-muted"><Icon className="size-4" aria-hidden /></span>
          <div className="min-w-0 flex-1">
            <h2 className="truncate text-base font-semibold text-fg">{device.name}</h2>
            <p className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-xs text-faint">
              <span>{device.identity && !device.confirmedFields?.includes("category") ? device.identity.label : KIND_LABEL[device.category]}</span>
              {device.ipAddresses[0] && <span className="tabular font-mono text-2xs">{device.ipAddresses[0]}</span>}
              <StatusDot tone={online.tone}>{online.label}</StatusDot>
            </p>
          </div>
          <IconButton label="Close device" size="sm" onClick={onClose}><X className="size-4" aria-hidden /></IconButton>
        </div>
        <div className="mt-3 flex items-center gap-2">
          {can("credential.use") && <Button size="sm" icon={<RefreshCw className="size-3.5" aria-hidden />} busy={checking} onClick={handleCheck}>Check now</Button>}
          {canOpenTerminal && <Button size="sm" icon={<SquareTerminal className="size-3.5" aria-hidden />} onClick={() => onOpenConsole(device.name)}>Terminal</Button>}
          {can("device.manage") && (
            <Menu
              label="More"
              trigger={<IconButton label="More actions" size="sm" variant="secondary" className="ml-auto"><Ellipsis className="size-4" aria-hidden /></IconButton>}
              items={[{ label: "Remove from inventory…", danger: true, icon: <Trash2 className="size-3.5" aria-hidden />, onSelect: () => setConfirmingDelete(true) }]}
            />
          )}
        </div>
        {check && <p role="status" className={`mt-2 text-xs ${check.ok ? "text-ok" : "text-warn"}`}>{check.text}</p>}
      </div>

      <Tabs
        label="Device"
        value={tab}
        onChange={setTab}
        items={[
          {
            id: "overview",
            label: "Overview",
            content: (
              <div className="space-y-6 p-4">
                {/* The one thing standing between this device and being managed — first, because it is what to do next. */}
                <SapCard key={deviceId} environmentId={environmentId} deviceId={deviceId} refreshKey={device} onChanged={refreshAll} onOpenRoutes={() => setTab("access")} />
                <IdentityPanel environmentId={environmentId} device={device} onChanged={refreshAll} />
                <Section title="Facts">
                  <dl>
                    <Fact label="Manufacturer">{device.manufacturer ?? <None />}</Fact>
                    <Fact label="Model">{device.model ?? <None />}</Fact>
                    <Fact label="System">{[device.operatingSystem, device.osVersion].filter(Boolean).join(" ") || <None />}</Fact>
                    <Fact label={viaVenya ? "venya executor" : "Addresses"}>{device.ipAddresses.length > 0 ? <span className="tabular font-mono text-2xs">{device.ipAddresses.join(", ")}</span> : <None />}</Fact>
                    {device.macAddresses.length > 0 && <Fact label="Hardware address"><span className="font-mono text-2xs">{device.macAddresses.join(", ")}</span></Fact>}
                    {device.parentDevice && <Fact label="Runs on">{device.parentDevice.name}</Fact>}
                    {device.providerRef && typeof device.providerRef.vmid !== "undefined" && <Fact label="Proxmox guest">{String(device.providerRef.vmid)}{device.providerRef.node ? ` on ${String(device.providerRef.node)}` : ""}</Fact>}
                    {device.children.length > 0 && <Fact label="Hosts">{device.children.map((child) => child.name).join(", ")}</Fact>}
                    {device.tags.length > 0 && <Fact label="Tags">{device.tags.join(", ")}</Fact>}
                    <Fact label="Last answered">{device.lastContactAt ? <span title={new Date(device.lastContactAt).toLocaleString()}>{timeAgo(device.lastContactAt)}</span> : "Never"}</Fact>
                    <Fact label="Added">{timeAgo(device.discoveredAt)}{device.discoverySource ? ` · ${describeSource(device.discoverySource)}` : ""}</Fact>
                  </dl>
                  {device.notes && <p className="rounded-md border border-line bg-canvas px-3 py-2 text-xs whitespace-pre-wrap text-muted">{device.notes}</p>}
                </Section>
                {device.recentMetrics.length > 0 && (
                  <Section title="Latest readings">
                    <dl>
                      {latestReadings(device).map((metric) => (
                        <Fact key={metric.id} label={metric.label ? `${describeMetric(metric.kind)} ${metric.label}` : describeMetric(metric.kind)}>
                          <span className="tabular">{metric.unit === "bytes" ? formatBytes(metric.value) : `${metric.value.toLocaleString(undefined, { maximumFractionDigits: 1 })}${metric.unit === "percent" ? "%" : ` ${metric.unit}`}`}</span>
                        </Fact>
                      ))}
                    </dl>
                  </Section>
                )}
              </div>
            ),
          },
          {
            id: "access",
            label: "Access",
            content: (
              <div className="space-y-6 p-4">
                {viaVenya && <Banner tone="info">Reached through a venya executor, using this environment&apos;s venya session — it needs no credential of its own. The address is the executor&apos;s id.</Banner>}
                {/* How TRACE reaches this device and how far it trusts what answers. */}
                <AccessRoutesPanel environmentId={environmentId} deviceId={deviceId} refreshKey={device} onChanged={refreshAll} />
                {mayManageCredentials ? (
                  <CredentialsSection environmentId={environmentId} deviceId={deviceId} credentials={device.credentials} enrollmentSession={enrollmentSession} onChanged={refreshAll} />
                ) : (
                  <p className="text-xs text-faint">Enrolling or removing a credential takes the Admin role in this environment.</p>
                )}
              </div>
            ),
          },
          {
            id: "storage",
            label: "Storage",
            content: <StoragePanel environmentId={environmentId} deviceId={deviceId} manageable={overSsh} />,
          },
          ...(can("device.manage")
            ? [
                {
                  id: "settings",
                  label: "Settings",
                  content: (
                    <div className="p-4">
                      <p className="text-xs text-faint">What you set here stands: discovery and re-identification leave a name, kind, manufacturer or model you chose alone.</p>
                      <DeviceEditForm environmentId={environmentId} device={device} onSaved={refreshAll} />
                    </div>
                  ),
                },
              ]
            : []),
        ]}
      />

      <Dialog
        open={confirmingDelete}
        onClose={() => setConfirmingDelete(false)}
        title={`Remove ${device.name}?`}
        description="This removes the record, its access routes and the credentials enrolled for it from TRACE. It does not touch the device itself, and it cannot be undone."
        size="sm"
        footer={
          <>
            <Button onClick={() => setConfirmingDelete(false)}>Keep it</Button>
            <Button variant="danger" onClick={handleDelete}>Remove from inventory</Button>
          </>
        }
      >
        <p className="text-xs text-muted">Command history and the audit record of what was done are kept.</p>
      </Dialog>
    </Shell>
  );
}

function Shell({ children, onClose, title, label }: { children: React.ReactNode; onClose: () => void; title: string; label?: string }) {
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      // Escape closes the device — unless something on top of it (a dialog, a menu) is what should close.
      if (event.key === "Escape" && !document.querySelector('[role="dialog"], [role="menu"]') && !(event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement || event.target instanceof HTMLSelectElement)) onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  return (
    <aside aria-label={label ?? title} className="flex h-full w-[30rem] shrink-0 flex-col border-l border-line bg-panel">
      {children}
    </aside>
  );
}

function None() {
  return <span className="text-faint">Not known</span>;
}

function describeSource(source: string): string {
  if (source.startsWith("discovery:proxmox")) return "listed by its Proxmox host";
  if (source.startsWith("discovery:venya")) return "synced from venya";
  if (source.startsWith("discovery")) return "found by discovery";
  if (source === "manual") return "added by hand";
  return source;
}

const METRIC: Record<string, string> = { CPU_UTILIZATION: "CPU", MEMORY_UTILIZATION: "Memory", MEMORY_USED_BYTES: "Memory used", MEMORY_TOTAL_BYTES: "Memory total", DISK_UTILIZATION: "Disk", DISK_USED_BYTES: "Disk used", DISK_TOTAL_BYTES: "Disk total", UPTIME_SECONDS: "Uptime", LOAD_AVERAGE: "Load" };
function describeMetric(kind: string): string {
  return METRIC[kind] ?? kind.toLowerCase().replace(/_/g, " ");
}

/** The newest reading of each kind — not fifty rows of history. */
function latestReadings(device: InfraDeviceDetail) {
  const seen = new Set<string>();
  return device.recentMetrics.filter((metric) => {
    const key = `${metric.kind}|${metric.label ?? ""}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }).slice(0, 8);
}
