"use client";

import { RefreshCw } from "lucide-react";
import { useState } from "react";
import { infraApi, InfraApiError } from "@/lib/infra-api";
import type { StorageOverview } from "@/lib/infra-types";
import { formatBytes } from "@/lib/device-kinds";
import { Badge, Banner, Button, EmptyState, Section, StatusDot, type Tone } from "@/components/ui";
import { useAccess } from "@/components/shell/access";

const HEALTH: Record<StorageOverview["disks"][number]["health"], { label: string; tone: Tone }> = {
  passed: { label: "Passed", tone: "ok" },
  failed: { label: "Failing", tone: "danger" },
  // Not "healthy": the disk's own verdict could not be read.
  unknown: { label: "Not determined", tone: "warn" },
};

/**
 * A device's storage as the device itself reports it: disks and their
 * own health verdicts, pools and arrays, filesystems, and what is
 * shared. Read on request, over the device's access route, with one
 * fixed read-only command. Where something could not be read, that is
 * what is shown — never a guess, and never "healthy" by default.
 *
 * Nothing here changes anything on the device.
 */
export function StoragePanel({ environmentId, deviceId, manageable }: { environmentId: string; deviceId: string; manageable: boolean }) {
  const { can } = useAccess();
  const [storage, setStorage] = useState<StorageOverview | null>(null);
  const [readAt, setReadAt] = useState<Date | null>(null);
  const [reading, setReading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function read() {
    setReading(true);
    setError(null);
    try {
      const result = await infraApi.runDiagnostic(environmentId, deviceId, "storage_overview");
      if (!result.storage) throw new InfraApiError(502, "The device answered, but not with anything TRACE could read as storage.");
      setStorage(result.storage);
      setReadAt(new Date());
    } catch (err) {
      setError(err instanceof InfraApiError ? err.message : "The device's storage could not be read.");
    } finally {
      setReading(false);
    }
  }

  if (!manageable) {
    return <EmptyState title="Storage is read from the device itself">TRACE reads disks, pools, filesystems and shares after signing in over SSH. This device is not managed over SSH yet — set that up under Access.</EmptyState>;
  }
  if (!can("credential.use")) {
    return <EmptyState title="Reading storage signs in to the device">That takes the Operator role in this environment.</EmptyState>;
  }

  const failing = storage?.disks.filter((disk) => disk.health === "failed") ?? [];
  const degraded = storage?.pools.filter((pool) => !pool.healthy) ?? [];

  return (
    <div className="space-y-6 p-4">
      <div className="flex items-center gap-3">
        <p className="min-w-0 flex-1 text-xs text-faint">{readAt ? `Read from the device at ${readAt.toLocaleTimeString()}.` : "Read from the device on request. Nothing on it is changed."}</p>
        <Button size="sm" variant={storage ? "secondary" : "primary"} icon={<RefreshCw className="size-3.5" aria-hidden />} busy={reading} onClick={read}>
          {storage ? "Read again" : "Read storage"}
        </Button>
      </div>

      {error && <Banner tone="danger" title="Storage could not be read">{error}</Banner>}

      {storage && (
        <>
          {(failing.length > 0 || degraded.length > 0) && (
            <Banner tone="danger" title="This device reports a storage problem">
              <ul className="space-y-0.5">
                {failing.map((disk) => <li key={disk.name}>Disk {disk.name} reports a failing health check{disk.healthDetail ? `: ${disk.healthDetail}` : "."}</li>)}
                {degraded.map((pool) => <li key={pool.name}>{pool.kind === "zfs" ? "Pool" : "Array"} {pool.name} is {pool.state.toLowerCase()}.</li>)}
              </ul>
              <p className="mt-1 text-faint">TRACE reports this; it does not repair, rebuild or reformat anything.</p>
            </Banner>
          )}

          {storage.undetermined.length > 0 && (
            <Banner tone="warn" title="What could not be determined">
              <ul className="space-y-0.5">
                {storage.undetermined.map((line, index) => <li key={index}>{line}</li>)}
              </ul>
            </Banner>
          )}

          <Section title="Disks">
            {storage.disks.length === 0 ? (
              <p className="text-xs text-faint">The device listed no disks.</p>
            ) : (
              <ul className="divide-y divide-line rounded-md border border-line">
                {storage.disks.map((disk) => (
                  <li key={disk.name} className="flex items-center gap-3 px-3 py-2 text-xs">
                    <span className="w-16 shrink-0 font-mono text-2xs text-fg">{disk.name}</span>
                    <span className="min-w-0 flex-1 truncate text-muted">{[disk.model, disk.rotational === undefined ? undefined : disk.rotational ? "spinning" : "solid state", disk.transport].filter(Boolean).join(" · ") || "No details reported"}</span>
                    <span className="tabular shrink-0 text-faint">{formatBytes(disk.sizeBytes)}</span>
                    <StatusDot tone={HEALTH[disk.health].tone} className="w-28 shrink-0">{HEALTH[disk.health].label}</StatusDot>
                  </li>
                ))}
              </ul>
            )}
          </Section>

          {storage.pools.length > 0 && (
            <Section title="Pools and arrays">
              <ul className="divide-y divide-line rounded-md border border-line">
                {storage.pools.map((pool) => (
                  <li key={`${pool.kind}-${pool.name}`} className="flex items-center gap-3 px-3 py-2 text-xs">
                    <span className="min-w-0 flex-1 truncate font-mono text-2xs text-fg">{pool.name}</span>
                    <Badge>{pool.kind === "zfs" ? "ZFS pool" : "md array"}</Badge>
                    <span className="tabular shrink-0 text-faint">{pool.sizeBytes ? `${formatBytes(pool.usedBytes ?? 0)} of ${formatBytes(pool.sizeBytes)}` : ""}</span>
                    <StatusDot tone={pool.healthy ? "ok" : "danger"} className="w-28 shrink-0">{pool.state}</StatusDot>
                  </li>
                ))}
              </ul>
            </Section>
          )}

          <Section title="Filesystems">
            {storage.filesystems.length === 0 ? (
              <p className="text-xs text-faint">The device listed no mounted filesystems.</p>
            ) : (
              <ul className="divide-y divide-line rounded-md border border-line">
                {storage.filesystems.map((filesystem) => (
                  <li key={filesystem.mount} className="px-3 py-2 text-xs">
                    <div className="flex items-baseline gap-3">
                      <span className="min-w-0 flex-1 truncate font-mono text-2xs text-fg">{filesystem.mount}</span>
                      <span className="shrink-0 text-faint">{filesystem.type}</span>
                      <span className="tabular shrink-0 text-muted">{formatBytes(filesystem.usedBytes)} <span className="text-faint">of {formatBytes(filesystem.sizeBytes)}</span></span>
                    </div>
                    <div className="mt-1.5 h-1 overflow-hidden rounded-full bg-raised-strong" role="progressbar" aria-valuenow={Math.round(filesystem.usedPercent)} aria-valuemin={0} aria-valuemax={100} aria-label={`${filesystem.mount} in use`}>
                      <div className={`h-full rounded-full ${filesystem.usedPercent >= 90 ? "bg-danger" : filesystem.usedPercent >= 75 ? "bg-warn" : "bg-accent"}`} style={{ width: `${Math.min(100, filesystem.usedPercent)}%` }} />
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </Section>

          <Section title="Shared over the network" description="A device that shares storage is not necessarily a NAS: this is what it does, not what it is.">
            {storage.shares.length === 0 ? (
              <p className="text-xs text-faint">Nothing shared over NFS or SMB was found.</p>
            ) : (
              <ul className="divide-y divide-line rounded-md border border-line">
                {storage.shares.map((share, index) => (
                  <li key={index} className="flex items-center gap-3 px-3 py-2 text-xs">
                    <Badge>{share.protocol}</Badge>
                    <span className="min-w-0 flex-1 truncate text-fg">{share.name}</span>
                    {share.path && share.path !== share.name && <span className="shrink-0 font-mono text-2xs text-faint">{share.path}</span>}
                  </li>
                ))}
              </ul>
            )}
          </Section>
        </>
      )}
    </div>
  );
}
