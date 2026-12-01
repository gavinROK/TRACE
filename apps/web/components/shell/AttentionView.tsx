"use client";

import { Radar } from "lucide-react";
import { PendingApprovalsPanel } from "@/components/ai/PendingApprovalsPanel";
import type { SapPending, SapStep } from "@/lib/infra-types";
import { Badge, Banner, Button, cn, EmptyState, PageHeader, Section, type Tone } from "@/components/ui";
import { useAccess } from "./access";

/**
 * Everything that is waiting on a person, in one place: actions a
 * program proposed and cannot carry out without a decision, and devices
 * that need something before TRACE can manage them.
 *
 * The list of devices is the server's own account of where each one
 * stands (System Autonomous Prompting). Choosing one opens it; the
 * device carries the form or the button for that step.
 */
interface AttentionViewProps {
  environmentId: string;
  pending: SapPending | null;
  selectedId: string | null;
  onSelectDevice: (id: string) => void;
  onOpenDiscovery: () => void;
  onChanged: () => void;
}

const STATUS: Record<SapStep["status"], { label: string; tone: Tone }> = {
  blocked: { label: "Blocked", tone: "danger" },
  "needs-input": { label: "Needs you", tone: "accent" },
  "needs-action": { label: "One click", tone: "neutral" },
  ready: { label: "Managed", tone: "ok" },
};

export function AttentionView({ environmentId, pending, selectedId, onSelectDevice, onOpenDiscovery, onChanged }: AttentionViewProps) {
  const { can } = useAccess();
  return (
    <div className="flex h-full flex-col">
      <PageHeader title="Attention" description="What is waiting on a person. Nothing here happens by itself." />
      <div className="flex-1 space-y-8 overflow-y-auto p-5">
        {can("audit.read") && (
          <Section title="Decisions" description="Actions an AI or another program proposed. None runs until someone approves it — and approving takes the right to do the thing yourself.">
            <PendingApprovalsPanel environmentId={environmentId} onChanged={onChanged} />
          </Section>
        )}

        <Section title="Devices" description="What stands between each device and being managed." actions={pending && pending.total > 0 ? <span className="tabular text-xs text-faint">{pending.ready} of {pending.total} managed</span> : undefined}>
          {!pending ? (
            <p className="text-xs text-faint">Working it out…</p>
          ) : pending.total === 0 ? (
            <div className="rounded-lg border border-line">
              <EmptyState
                title="No devices yet"
                action={can("discovery.run") ? <Button variant="primary" icon={<Radar className="size-4" aria-hidden />} onClick={onOpenDiscovery}>Discover devices</Button> : undefined}
              >
                Discover what is on an authorized network, or add a device by hand under Infrastructure.
              </EmptyState>
            </div>
          ) : pending.pending.length === 0 ? (
            <Banner tone="ok" title="Every device is managed">Nothing needs you.</Banner>
          ) : (
            <ul className="divide-y divide-line overflow-hidden rounded-lg border border-line">
              {pending.pending.map((step) => (
                <li key={step.deviceId}>
                  <button
                    onClick={() => onSelectDevice(step.deviceId)}
                    aria-current={selectedId === step.deviceId ? "true" : undefined}
                    className={cn("flex w-full items-start gap-3 px-4 py-3 text-left transition-colors", selectedId === step.deviceId ? "bg-raised" : "bg-panel hover:bg-raised")}
                  >
                    <span className="min-w-0 flex-1">
                      <span className="flex items-baseline gap-2">
                        <span className="text-sm font-medium text-fg">{step.deviceName}</span>
                        <span className="truncate text-xs text-faint">
                          {step.identification.likely}
                          {step.identification.basis === "inferred" && " (inferred)"}
                          {step.identification.basis === "stated" && " (set by a person)"}
                        </span>
                      </span>
                      <span className="mt-0.5 block text-xs text-muted">{step.summary}</span>
                    </span>
                    <Badge tone={STATUS[step.status].tone}>{STATUS[step.status].label}</Badge>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </Section>
      </div>
    </div>
  );
}
