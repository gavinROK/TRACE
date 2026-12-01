"use client";

import { ChevronRight, RefreshCw } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { infraApi, InfraApiError } from "@/lib/infra-api";
import type { DeviceEvidence, IdentityView, InfraDeviceDetail } from "@/lib/infra-types";
import { CONFIDENCE, KIND_LABEL, timeAgo } from "@/lib/device-kinds";
import { Badge, Banner, Button, Section, Skeleton } from "@/components/ui";
import { useAccess } from "@/components/shell/access";

const SOURCE: Record<string, { label: string; signedIn: boolean }> = {
  port: { label: "Ports that answer", signedIn: false },
  "ssh-banner": { label: "SSH banner", signedIn: false },
  http: { label: "Web interface", signedIn: false },
  tls: { label: "TLS certificate", signedIn: false },
  mdns: { label: "mDNS announcement", signedIn: false },
  ssdp: { label: "UPnP description", signedIn: false },
  netbios: { label: "NetBIOS name", signedIn: false },
  "reverse-dns": { label: "DNS name", signedIn: false },
  arp: { label: "Hardware address", signedIn: false },
  oui: { label: "Interface manufacturer", signedIn: false },
  gateway: { label: "Network role", signedIn: false },
  "ssh-facts": { label: "Read from the device over SSH", signedIn: true },
  proxmox: { label: "Reported by Proxmox", signedIn: true },
  venya: { label: "Reported by venya", signedIn: true },
};

/**
 * What TRACE thinks a device is — and never just that. Beside the
 * conclusion: how sure it is, the observations it rests on, what a
 * person should know before relying on it, and which parts a person set
 * themselves (those are theirs; looking again does not change them).
 */
export function IdentityPanel({ environmentId, device, onChanged }: { environmentId: string; device: InfraDeviceDetail; onChanged: () => void }) {
  const { can } = useAccess();
  const [view, setView] = useState<IdentityView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [looking, setLooking] = useState(false);
  const [showEvidence, setShowEvidence] = useState(false);

  const load = useCallback(() => {
    return infraApi
      .deviceIdentity(environmentId, device.id)
      .then((next) => {
        setView(next);
        setError(null);
      })
      .catch((err: unknown) => setError(err instanceof InfraApiError ? err.message : "What TRACE knows about this device could not be read."));
  }, [environmentId, device.id]);

  useEffect(() => {
    void load();
  }, [load, device.updatedAt]);

  async function lookAgain() {
    setLooking(true);
    setError(null);
    try {
      setView(await infraApi.refreshDeviceIdentity(environmentId, device.id));
      onChanged();
    } catch (err) {
      setError(err instanceof InfraApiError ? err.message : "TRACE could not look at this device.");
    } finally {
      setLooking(false);
    }
  }

  const classification = view?.classification ?? null;
  const confirmed = new Set(view?.confirmedFields ?? device.confirmedFields ?? []);
  const confidence = classification ? CONFIDENCE[classification.confidenceLabel] : null;
  // A person's word and TRACE's conclusion are both shown when they differ: neither silently replaces the other.
  const disagrees = classification && confirmed.has("category") && classification.category !== device.category && classification.category !== "UNKNOWN";

  return (
    <Section
      title="What it is"
      actions={
        can("discovery.run") && device.ipAddresses.length > 0 ? (
          <Button size="sm" variant="ghost" icon={<RefreshCw className="size-3.5" aria-hidden />} busy={looking} onClick={lookAgain}>
            Look again
          </Button>
        ) : undefined
      }
    >
      {error && <Banner tone="danger">{error}</Banner>}
      {view === null && !error ? (
        <div className="space-y-2"><Skeleton className="h-5 w-48" /><Skeleton className="h-3 w-64" /></div>
      ) : (
        <div className="space-y-3">
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <p className="text-sm font-medium text-fg">{confirmed.has("category") ? KIND_LABEL[device.category] : (classification?.label ?? KIND_LABEL[device.category])}</p>
              {confirmed.has("category") ? <Badge title="Discovery does not change what a person set.">Set by a person</Badge> : confidence && <Badge tone={confidence.tone} title={confidence.says}>{confidence.label}</Badge>}
            </div>
            <p className="mt-0.5 text-xs text-faint">
              {!classification
                ? "TRACE has not looked at this device yet."
                : confirmed.has("category")
                  ? "A person set this. TRACE keeps looking, and shows what it concludes below, but does not change it."
                  : `${confidence?.says} Last looked ${timeAgo(view?.identifiedAt)}.`}
            </p>
          </div>

          {disagrees && classification && (
            <Banner tone="info" title={`TRACE's own reading is different: ${classification.label}`}>
              What a person set stands. If the reading below is right, change the kind under Settings; if it is wrong, nothing needs doing.
            </Banner>
          )}

          {classification && classification.reasons.length > 0 && (
            <div>
              <p className="text-2xs font-medium tracking-wide text-faint uppercase">Why</p>
              <ul className="mt-1 space-y-1">
                {classification.reasons.slice(0, 5).map((reason, index) => (
                  <li key={index} className="text-xs">
                    <span className="text-fg">{reason.claim}</span>
                    <span className="text-faint"> — {reason.because}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {classification && classification.roles.length > 0 && (
            <div>
              <p className="text-2xs font-medium tracking-wide text-faint uppercase">What it does</p>
              <ul className="mt-1 flex flex-wrap gap-1.5">
                {classification.roles.map((role) => (
                  <li key={role}><Badge>{role}</Badge></li>
                ))}
              </ul>
            </div>
          )}

          {classification && classification.caveats.length > 0 && (
            <Banner tone="warn" title="Before relying on this">
              <ul className="space-y-1">
                {classification.caveats.map((caveat, index) => (
                  <li key={index}>{caveat}</li>
                ))}
              </ul>
            </Banner>
          )}

          {classification?.manufacturer && classification.manufacturer.confidence < 60 && !device.manufacturer && (
            <p className="text-xs text-faint">
              Interface made by <span className="text-muted">{classification.manufacturer.value}</span> — {classification.manufacturer.because}.
            </p>
          )}

          {view && view.evidence.length > 0 && (
            <div>
              <button onClick={() => setShowEvidence((shown) => !shown)} aria-expanded={showEvidence} className="flex items-center gap-1 text-xs text-muted hover:text-fg">
                <ChevronRight className={`size-3.5 transition-transform ${showEvidence ? "rotate-90" : ""}`} aria-hidden />
                {view.evidence.length} observation{view.evidence.length === 1 ? "" : "s"} on record
              </button>
              {showEvidence && <EvidenceList evidence={view.evidence} />}
            </div>
          )}
        </div>
      )}
    </Section>
  );
}

function EvidenceList({ evidence }: { evidence: DeviceEvidence[] }) {
  const bySource = evidence.reduce((groups, row) => groups.set(row.source, [...(groups.get(row.source) ?? []), row]), new Map<string, DeviceEvidence[]>());
  return (
    <div className="mt-2 space-y-2.5 rounded-md border border-line bg-canvas p-3">
      <p className="text-2xs text-faint">Everything below is what TRACE observed. What was seen from outside can be imitated by a device on the network; what was read after signing in cannot.</p>
      {[...bySource.entries()].map(([source, rows]) => (
        <div key={source}>
          <p className="flex items-center gap-1.5 text-2xs font-medium text-muted">
            {SOURCE[source]?.label ?? source}
            {SOURCE[source]?.signedIn && <Badge tone="ok">Signed in</Badge>}
          </p>
          <ul className="mt-0.5 space-y-0.5">
            {rows.map((row, index) => (
              <li key={index} className="flex gap-2 font-mono text-2xs">
                <span className="w-28 shrink-0 text-faint">{row.kind}</span>
                <span className="min-w-0 flex-1 break-all text-muted" title={row.detail ?? undefined}>{row.value}</span>
              </li>
            ))}
          </ul>
        </div>
      ))}
    </div>
  );
}
