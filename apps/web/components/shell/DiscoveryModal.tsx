"use client";

import { Check, ChevronRight, Radar } from "lucide-react";
import { useEffect, useState } from "react";
import { infraApi, InfraApiError } from "@/lib/infra-api";
import type { DetectedLocalNetwork, DiscoveryCandidate, NetworkScanResult } from "@/lib/infra-discovery-types";
import { CONFIDENCE, KIND_ICON, KIND_LABEL } from "@/lib/device-kinds";
import { Badge, Banner, Button, Dialog, EmptyState, Field, Input, Loading } from "@/components/ui";

type Step = "detecting" | "confirm" | "scanning" | "results" | "error";

interface DiscoveryModalProps {
  environmentId: string;
  onClose: () => void;
  onImported: () => void;
}

/**
 * Looking at a network, in three steps a person stays in charge of:
 * which range (only ones the installation authorized), what was found
 * (each with what TRACE concluded and why), and what to add (only what
 * is chosen). Nothing is signed in to here.
 */
export function DiscoveryModal({ environmentId, onClose, onImported }: DiscoveryModalProps) {
  const [step, setStep] = useState<Step>("detecting");
  const [local, setLocal] = useState<DetectedLocalNetwork | null>(null);
  const [cidr, setCidr] = useState("");
  const [result, setResult] = useState<NetworkScanResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [importing, setImporting] = useState<string | null>(null);
  const [imported, setImported] = useState<Set<string>>(new Set());
  const [expanded, setExpanded] = useState<string | null>(null);

  useEffect(() => {
    let current = true;
    infraApi
      .detectLocalNetwork(environmentId)
      .then((detected) => {
        if (!current) return;
        setLocal(detected);
        setCidr(detected.subnetCidr ?? "");
        setStep("confirm");
      })
      .catch((err) => {
        if (!current) return;
        setError(err instanceof InfraApiError ? err.message : "The network TRACE is on could not be read.");
        setStep("error");
      });
    return () => {
      current = false;
    };
  }, [environmentId]);

  async function handleScan() {
    setStep("scanning");
    setError(null);
    try {
      setResult(await infraApi.scanSubnet(environmentId, cidr));
      setStep("results");
    } catch (err) {
      setError(err instanceof InfraApiError ? err.message : "The scan failed.");
      setStep("error");
    }
  }

  async function handleImport(candidate: DiscoveryCandidate) {
    setImporting(candidate.ip);
    setError(null);
    try {
      await infraApi.importCandidate(environmentId, { ...candidate, name: candidate.suggestedName, category: candidate.suggestedCategory });
      setImported((prev) => new Set(prev).add(candidate.ip));
      onImported();
    } catch (err) {
      setError(err instanceof InfraApiError ? err.message : `${candidate.ip} could not be added.`);
    } finally {
      setImporting(null);
    }
  }

  async function handleImportAll(candidates: DiscoveryCandidate[]) {
    for (const candidate of candidates) await handleImport(candidate);
  }

  const fresh = result?.candidates.filter((candidate) => !candidate.alreadyKnown && !imported.has(candidate.ip)) ?? [];

  return (
    <Dialog
      open
      onClose={onClose}
      title="Discover devices"
      description="TRACE looks at a range it is authorized for and reports what answers. Nothing is signed in to, and nothing is added until you choose it."
      size="lg"
      footer={
        step === "confirm" ? (
          <>
            <Button onClick={onClose}>Cancel</Button>
            <Button variant="primary" icon={<Radar className="size-4" aria-hidden />} onClick={handleScan} disabled={!cidr || local?.scopeSource === "none"}>Scan {cidr || "…"}</Button>
          </>
        ) : step === "results" ? (
          <>
            <Button onClick={() => setStep("confirm")}>Scan another range</Button>
            {fresh.length > 1 && <Button onClick={() => handleImportAll(fresh)} busy={importing !== null}>Add all {fresh.length}</Button>}
            <Button variant="primary" onClick={onClose}>Done</Button>
          </>
        ) : step === "error" ? (
          <>
            <Button onClick={onClose}>Close</Button>
            {local && <Button variant="primary" onClick={() => setStep("confirm")}>Back</Button>}
          </>
        ) : undefined
      }
    >
      {step === "detecting" && <Loading label="Reading which networks TRACE may look at…" className="py-10" />}

      {step === "error" && <Banner tone="danger" title="That did not work">{error}</Banner>}

      {step === "confirm" && local && (
        <div className="space-y-4">
          {local.scopeSource === "none" ? (
            <Banner tone="warn" title="No network is authorized for discovery">
              Whoever runs this installation sets the ranges TRACE may look at (<code className="font-mono">TRACE_DISCOVERY_SCOPES</code>, for example <code className="font-mono">192.168.1.0/24</code>) and restarts it. Until then nothing is scanned.
            </Banner>
          ) : (
            <>
              <div>
                <p className="text-xs font-medium text-muted">{local.scopeSource === "configured" ? "Networks this installation is authorized to look at" : "The network TRACE's own machine is on"}</p>
                <div className="mt-1.5 flex flex-wrap gap-1.5">
                  {local.scopes.map((scope) => (
                    <button key={scope} type="button" onClick={() => setCidr(scope)} aria-pressed={cidr === scope} className={`h-7 rounded-md border px-2.5 font-mono text-xs transition-colors ${cidr === scope ? "border-accent bg-accent-soft text-accent-fg" : "border-line-strong text-muted hover:border-faint"}`}>
                      {scope}
                    </button>
                  ))}
                </div>
              </div>
              <Field label="Range to scan" hint="All or part of an authorized network — at most 1,024 addresses at a time. A range outside them is refused by the server, whatever is typed here.">
                {(control) => <Input {...control} value={cidr} onChange={(e) => setCidr(e.target.value)} placeholder="192.168.1.0/24" className="font-mono" />}
              </Field>
              <ul className="space-y-1 text-xs text-faint">
                <li>What happens: each address is asked whether anything answers, and what answers is asked what it is — a few well-known ports, its web page title, the names it announces.</li>
                <li>What does not: no password is tried, nothing is logged in to, and nothing is changed.</li>
              </ul>
            </>
          )}
        </div>
      )}

      {step === "scanning" && <Loading label={`Looking at ${cidr}. Each host that answers is asked what it is — this can take a minute.`} className="py-10" />}

      {step === "results" && result && (
        <div className="space-y-3">
          <p className="text-xs text-faint">
            {result.candidates.length === 0 ? `Nothing answered in ${result.subnetCidr}.` : `${result.candidates.length} host${result.candidates.length === 1 ? "" : "s"} answered in ${result.subnetCidr}.`}{" "}
            {result.sweep === "tcp" && "Hosts were found by asking each address over TCP, so one that drops every connection is not seen."}
          </p>
          {error && <Banner tone="danger">{error}</Banner>}
          {result.candidates.length === 0 ? (
            <EmptyState title="Nothing answered">Check the range, and that TRACE can reach that network from where it runs.</EmptyState>
          ) : (
            <ul className="divide-y divide-line rounded-md border border-line">
              {result.candidates.map((candidate) => {
                const identity = candidate.identity;
                const Icon = KIND_ICON[candidate.suggestedCategory] ?? KIND_ICON.UNKNOWN;
                const confidence = identity ? CONFIDENCE[identity.confidenceLabel] : CONFIDENCE.unknown;
                const added = imported.has(candidate.ip);
                const open = expanded === candidate.ip;
                return (
                  <li key={candidate.ip}>
                    <div className="flex items-center gap-3 px-3 py-2">
                      <button type="button" onClick={() => setExpanded(open ? null : candidate.ip)} aria-expanded={open} aria-label={`${open ? "Hide" : "Show"} why for ${candidate.ip}`} className="flex size-6 shrink-0 items-center justify-center rounded-sm text-faint hover:bg-raised hover:text-fg">
                        <ChevronRight className={`size-3.5 transition-transform ${open ? "rotate-90" : ""}`} aria-hidden />
                      </button>
                      <Icon className="size-4 shrink-0 text-faint" aria-hidden />
                      <div className="min-w-0 flex-1">
                        <p className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-sm">
                          <span className="truncate font-medium text-fg">{candidate.suggestedName}</span>
                          <span className="tabular font-mono text-2xs text-faint">{candidate.ip}</span>
                          {candidate.isGateway && <Badge>Gateway</Badge>}
                        </p>
                        <p className="flex flex-wrap items-center gap-x-2 text-xs text-faint">
                          <span>{identity?.label ?? KIND_LABEL[candidate.suggestedCategory]}</span>
                          <Badge tone={confidence.tone} title={confidence.says}>{confidence.label}</Badge>
                        </p>
                      </div>
                      {candidate.alreadyKnown ? (
                        <Badge title={candidate.existingDeviceName}>Already here{candidate.existingDeviceName ? ` as ${candidate.existingDeviceName}` : ""}</Badge>
                      ) : added ? (
                        <Badge tone="ok"><Check className="mr-1 size-3" aria-hidden />Added</Badge>
                      ) : (
                        <Button size="sm" busy={importing === candidate.ip} disabled={importing !== null} onClick={() => handleImport(candidate)}>
                          {candidate.recognized?.strength === "strong" ? "Update" : "Add"}
                        </Button>
                      )}
                    </div>
                    {candidate.recognized && !candidate.alreadyKnown && !added && (
                      <p className="border-t border-line bg-canvas px-12 py-1.5 text-xs text-muted">
                        {candidate.recognized.strength === "strong" ? "This is" : "This may be"} <span className="text-fg">{candidate.recognized.name}</span>
                        {candidate.recognized.previousAddress ? `, last seen at ${candidate.recognized.previousAddress}` : ""} — recognized by {candidate.recognized.by}.
                        {candidate.recognized.strength === "strong" ? " Adding it updates that device rather than making a second one. Its access is not moved: TRACE will ask before presenting anything at the new address." : " A name alone is not enough to be sure, so it would be added as a new device."}
                      </p>
                    )}
                    {open && (
                      <div className="space-y-2 border-t border-line bg-canvas px-12 py-2.5 text-xs">
                        {identity && identity.reasons.length > 0 ? (
                          <ul className="space-y-1">
                            {identity.reasons.slice(0, 5).map((reason, index) => (
                              <li key={index}><span className="text-fg">{reason.claim}</span><span className="text-faint"> — {reason.because}</span></li>
                            ))}
                          </ul>
                        ) : (
                          <p className="text-faint">Something answers at this address, but nothing it said identifies what it is.</p>
                        )}
                        {identity?.roles.length ? <p className="text-faint">{identity.roles.join(" · ")}</p> : null}
                        {identity?.caveats.map((caveat, index) => <p key={index} className="text-warn">{caveat}</p>)}
                        {candidate.mac && (
                          <p className="text-faint">
                            Hardware address <span className="font-mono text-2xs text-muted">{candidate.mac}</span>
                            {candidate.vendorGuess ? ` · interface registered to ${candidate.vendorGuess}` : ""}
                            {candidate.macSeenBy ? ` · seen by ${candidate.macSeenBy}` : ""}
                          </p>
                        )}
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      )}
    </Dialog>
  );
}
