"use client";

import { useEffect, useMemo, useState } from "react";
import { infraApi, InfraApiError } from "@/lib/infra-api";
import type { AuditEntry, InfraCommandRun, InfraDeviceSummary } from "@/lib/infra-types";
import { describeActor, timeAgo } from "@/lib/device-kinds";
import { Badge, EmptyState, Input, Loading, PageHeader, StatusDot, Table, Tabs, Td, Th, Tr, type Tone } from "@/components/ui";
import { useAccess } from "./access";

const RUN_TONE: Record<string, Tone> = { SUCCEEDED: "ok", FAILED: "danger", TIMED_OUT: "warn", CANCELLED: "neutral", INTERRUPTED: "warn", RUNNING: "accent", PENDING: "neutral" };
const RUN_LABEL: Record<string, string> = { SUCCEEDED: "Succeeded", FAILED: "Failed", TIMED_OUT: "Timed out", CANCELLED: "Cancelled", INTERRUPTED: "Interrupted", RUNNING: "Running", PENDING: "Waiting" };

/**
 * The record: every command TRACE ran and for whom, and everything else
 * that was done or refused. Read-only — the record is not something an
 * interface edits.
 */
export function ActivityView({ environmentId, devices, onSelectDevice }: { environmentId: string; devices: InfraDeviceSummary[]; onSelectDevice: (id: string) => void }) {
  const { can, me, loaded } = useAccess();
  const [tab, setTab] = useState("commands");
  const [runs, setRuns] = useState<InfraCommandRun[] | null>(null);
  const [entries, setEntries] = useState<AuditEntry[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const allowed = can("audit.read");

  useEffect(() => {
    if (!allowed) return;
    let current = true;
    const fail = (err: unknown) => current && setError(err instanceof InfraApiError ? err.message : "The record could not be read.");
    infraApi.listCommandRuns(environmentId, 100).then((list) => current && setRuns(list)).catch(fail);
    infraApi.listAuditLog(environmentId, 200).then((list) => current && setEntries(list)).catch(fail);
    return () => {
      current = false;
    };
  }, [environmentId, allowed]);

  const deviceByName = useMemo(() => new Map(devices.map((device) => [device.name, device.id])), [devices]);
  const needle = query.trim().toLowerCase();
  const shownRuns = (runs ?? []).filter((run) => !needle || [run.command, run.targetLabel, run.status].some((value) => value.toLowerCase().includes(needle)));
  const shownEntries = (entries ?? []).filter((entry) => !needle || [entry.action, entry.actor, entry.outcome].some((value) => value.toLowerCase().includes(needle)));

  if (loaded && !allowed) {
    return (
      <div className="flex h-full flex-col">
        <PageHeader title="Activity" />
        <EmptyState className="flex-1" title="The record is not open to your role">Reading what was run, and by whom, takes the Operator role in this environment.</EmptyState>
      </div>
    );
  }

  return (
    <div className="flex h-full flex-col">
      <PageHeader title="Activity" description="What was run, and everything else that was done or refused." actions={<Input aria-label="Filter activity" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Filter" className="w-56" />} />
      {error && <p role="alert" className="border-b border-line px-5 py-2 text-xs text-danger">{error}</p>}
      <Tabs
        label="Activity"
        value={tab}
        onChange={setTab}
        items={[
          {
            id: "commands",
            label: "Commands",
            content:
              runs === null ? (
                <Loading className="py-10" />
              ) : shownRuns.length === 0 ? (
                <EmptyState title={runs.length === 0 ? "No commands have been run" : "Nothing matches"}>{runs.length === 0 ? "Commands run from the terminal, or approved from Attention, appear here." : undefined}</EmptyState>
              ) : (
                <Table label="Commands">
                  <thead>
                    <tr>
                      <Th>Command</Th>
                      <Th>On</Th>
                      <Th>Result</Th>
                      <Th>For</Th>
                      <Th className="text-right">When</Th>
                    </tr>
                  </thead>
                  <tbody>
                    {shownRuns.map((run, index) => {
                      const deviceId = run.deviceId ?? deviceByName.get(run.targetLabel);
                      return (
                        <Tr key={run.id ?? `${run.createdAt}-${index}`} onOpen={deviceId ? () => onSelectDevice(deviceId) : undefined} label={deviceId ? `Open ${run.targetLabel}` : undefined}>
                          <Td className="max-w-md">
                            <span className="block truncate font-mono text-2xs text-fg" title={run.command}>{run.command}</span>
                          </Td>
                          <Td>{run.targetLabel}</Td>
                          <Td>
                            <StatusDot tone={RUN_TONE[run.status] ?? "neutral"}>
                              {RUN_LABEL[run.status] ?? run.status}
                              {run.exitCode !== null && run.exitCode !== 0 ? ` (exit ${run.exitCode})` : ""}
                            </StatusDot>
                          </Td>
                          <Td className="text-faint">{describeActor(run.requestedBy, me?.actor)}</Td>
                          <Td className="tabular text-right text-faint" title={new Date(run.createdAt).toLocaleString()}>{timeAgo(run.createdAt)}</Td>
                        </Tr>
                      );
                    })}
                  </tbody>
                </Table>
              ),
          },
          {
            id: "audit",
            label: "Everything",
            content:
              entries === null ? (
                <Loading className="py-10" />
              ) : shownEntries.length === 0 ? (
                <EmptyState title={entries.length === 0 ? "Nothing has been recorded yet" : "Nothing matches"} />
              ) : (
                <Table label="Audit log">
                  <thead>
                    <tr>
                      <Th>What</Th>
                      <Th>Outcome</Th>
                      <Th>By</Th>
                      <Th className="text-right">When</Th>
                    </tr>
                  </thead>
                  <tbody>
                    {shownEntries.map((entry) => (
                      <Tr key={entry.id}>
                        <Td className="font-mono text-2xs text-fg">{entry.action}</Td>
                        <Td><Badge tone={entry.outcome === "success" ? "ok" : entry.outcome === "denied" ? "warn" : "danger"}>{entry.outcome === "success" ? "Done" : entry.outcome === "denied" ? "Refused" : "Failed"}</Badge></Td>
                        <Td className="text-faint">{describeActor(entry.actor, me?.actor)}</Td>
                        <Td className="tabular text-right text-faint" title={new Date(entry.createdAt).toLocaleString()}>{timeAgo(entry.createdAt)}</Td>
                      </Tr>
                    ))}
                  </tbody>
                </Table>
              ),
          },
        ]}
      />
    </div>
  );
}
