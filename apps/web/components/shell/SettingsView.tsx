"use client";

import { useCallback, useEffect, useState } from "react";
import { infraApi } from "@/lib/infra-api";
import type { InfraCredentialSummary, InfraEnvironment, Me, PlanLimitKey, PlanStatus } from "@/lib/infra-types";
import { AiSettingsPanel } from "@/components/ai/AiSettingsPanel";
import { McpSettingsPanel } from "@/components/mcp/McpSettingsPanel";
import { AccountPanel } from "@/components/settings/AccountPanel";
import { ApiClientsPanel } from "@/components/settings/ApiClientsPanel";
import { PeoplePanel } from "@/components/settings/PeoplePanel";
import { VenyaSettingsPanel } from "@/components/venya/VenyaSettingsPanel";
import { Badge, Button, cn, EmptyState, Fact, PageHeader, Panel, Section } from "@/components/ui";
import { useAccess } from "./access";

interface SettingsViewProps {
  me: Me;
  environment: InfraEnvironment;
  environments: InfraEnvironment[];
  onLogout: () => void;
  /** Something here added or changed devices (a venya sync) — lets the shell refresh its device list and topology. */
  onInventoryChanged?: () => void;
}

/**
 * Settings, by whose they are: yours (Account), the organization's
 * (People, API clients, Plan), and this environment's (Environment,
 * Integrations, Credentials). A section someone's role does not open is
 * not listed — and the server refuses it either way.
 */
type SectionId = "account" | "people" | "clients" | "environment" | "integrations" | "credentials" | "plan";

const USAGE_ROWS: { key: PlanLimitKey; label: string }[] = [
  { key: "environments", label: "Environments" },
  { key: "devices", label: "Devices" },
  { key: "operators", label: "People" },
];

export function SettingsView({ me, environment, environments, onLogout, onInventoryChanged }: SettingsViewProps) {
  const { can, roleLabel, organizationId, administersOrganization } = useAccess();
  const [section, setSection] = useState<SectionId>("account");
  const [credentials, setCredentials] = useState<InfraCredentialSummary[] | null>(null);
  const [plan, setPlan] = useState<PlanStatus | null>(null);
  const seesCredentials = can("credential.use");

  const reload = useCallback(() => {
    if (seesCredentials) infraApi.listCredentials(environment.id).then(setCredentials).catch(() => setCredentials([]));
    infraApi.getPlan().then(setPlan).catch(() => setPlan(null));
  }, [environment.id, seesCredentials]);

  useEffect(() => {
    reload();
  }, [reload]);

  // Connecting or disconnecting venya stores or removes a credential and can add devices.
  const handleVenyaChanged = useCallback(() => {
    reload();
    onInventoryChanged?.();
  }, [reload, onInventoryChanged]);

  async function handleRemoveCredential(id: string) {
    await infraApi.deleteCredential(environment.id, id);
    setCredentials((previous) => (previous ?? []).filter((credential) => credential.id !== id));
  }

  const groups: { heading: string; items: { id: SectionId; label: string; show: boolean }[] }[] = [
    { heading: "You", items: [{ id: "account", label: "Account", show: true }] },
    {
      heading: "Organization",
      items: [
        { id: "people", label: "People and access", show: administersOrganization && Boolean(organizationId) },
        { id: "clients", label: "API clients", show: administersOrganization && Boolean(organizationId) },
        { id: "plan", label: "Plan and usage", show: true },
      ],
    },
    {
      heading: environment.name,
      items: [
        { id: "environment", label: "Environment", show: true },
        { id: "integrations", label: "Integrations", show: can("integration.manage") },
        { id: "credentials", label: "Credentials", show: seesCredentials },
      ],
    },
  ];
  const visible = groups.flatMap((group) => group.items).filter((item) => item.show);
  const active = visible.some((item) => item.id === section) ? section : "account";

  return (
    <div className="flex h-full flex-col">
      <PageHeader title="Settings" />
      <div className="flex min-h-0 flex-1">
        <nav aria-label="Settings sections" className="w-52 shrink-0 space-y-4 overflow-y-auto border-r border-line p-3">
          {groups.map((group) => {
            const items = group.items.filter((item) => item.show);
            if (items.length === 0) return null;
            return (
              <div key={group.heading}>
                <p className="truncate px-2.5 pb-1 text-2xs font-medium tracking-wide text-faint uppercase">{group.heading}</p>
                <ul className="space-y-0.5">
                  {items.map((item) => (
                    <li key={item.id}>
                      <button onClick={() => setSection(item.id)} aria-current={active === item.id ? "page" : undefined} className={cn("flex h-8 w-full items-center rounded-md px-2.5 text-left text-sm transition-colors", active === item.id ? "bg-raised text-fg" : "text-muted hover:bg-panel hover:text-fg")}>
                        {item.label}
                      </button>
                    </li>
                  ))}
                </ul>
              </div>
            );
          })}
        </nav>

        <div className="min-w-0 flex-1 overflow-y-auto p-6">
          {active === "account" && <AccountPanel me={me} onLogout={onLogout} />}

          {active === "people" && organizationId && <PeoplePanel organizationId={organizationId} environments={environments} me={me} />}

          {active === "clients" && organizationId && <ApiClientsPanel organizationId={organizationId} environments={environments} />}

          {active === "plan" && (
            <div className="max-w-xl">
              <Section title="Plan and usage">
                {!plan ? (
                  <p className="text-xs text-faint">Plan information is not available from this server.</p>
                ) : (
                  <>
                    <Panel className="p-4">
                      <p className="text-sm font-medium text-fg">{plan.plan.name}</p>
                      <p className="mt-1 text-xs text-muted">{plan.edition === "self-hosted" ? "This installation runs on your own hardware. Nothing is metered and nothing is limited." : "Usage counts toward this plan's limits."}</p>
                    </Panel>
                    <dl className="rounded-lg border border-line px-4 py-1">
                      {USAGE_ROWS.map((row) => (
                        <Fact key={row.key} label={row.label}><span className="tabular">{plan.usage[row.key]}</span> <span className="text-faint">· {plan.plan.limits[row.key] === null ? "no limit" : `of ${plan.plan.limits[row.key]}`}</span></Fact>
                      ))}
                      <Fact label="Credentials"><span className="tabular">{plan.usage.credentials}</span> <span className="text-faint">· no limit</span></Fact>
                    </dl>
                  </>
                )}
              </Section>
            </div>
          )}

          {active === "environment" && (
            <div className="max-w-xl">
              <Section title="Environment">
                <dl>
                  <Fact label="Name">{environment.name}</Fact>
                  <Fact label="Short name"><span className="font-mono text-2xs">{environment.slug}</span></Fact>
                  <Fact label="Devices"><span className="tabular">{environment.deviceCount}</span></Fact>
                  <Fact label="Your role here">{roleLabel ? <Badge tone="accent">{roleLabel}</Badge> : "—"}</Fact>
                </dl>
                {administersOrganization && <p className="text-xs text-faint">Who else has access here is set under People and access.</p>}
              </Section>
            </div>
          )}

          {active === "integrations" && (
            <div className="max-w-3xl space-y-8">
              <Section title="AI assistant" description="Optional. Uses your own Anthropic API key; nothing it proposes runs without a person's approval."><AiSettingsPanel /></Section>
              <Section title="Claude and other MCP clients" description="Connect Claude Desktop or Claude Code to this installation with one command."><McpSettingsPanel organizationId={organizationId} administers={administersOrganization} environments={environments} environment={environment} /></Section>
              <Section title="venya" description="Optional agent-based execution: sandboxed, and its secrets never reach TRACE."><VenyaSettingsPanel environmentId={environment.id} onChanged={handleVenyaChanged} /></Section>
            </div>
          )}

          {active === "credentials" && (
            <div className="max-w-2xl">
              <Section title="Credentials" description="What TRACE signs in with. Stored encrypted; never shown again after they are entered, to anyone.">
                {credentials === null ? (
                  <p className="text-xs text-faint">Loading…</p>
                ) : credentials.length === 0 ? (
                  <div className="rounded-lg border border-line">
                    <EmptyState title="No credentials yet">TRACE asks for one when a device needs it — look under Attention, or open a device.</EmptyState>
                  </div>
                ) : (
                  <ul className="divide-y divide-line rounded-lg border border-line">
                    {credentials.map((credential) => (
                      <li key={credential.id} className="flex items-center gap-3 px-3 py-2 text-xs">
                        <span className="min-w-0 flex-1 truncate text-fg">{credential.label}</span>
                        <Badge>{credential.protocol.replace(/_/g, " ")}</Badge>
                        <span className="w-28 text-faint">{credential.deviceId ? "One device" : "Whole environment"}</span>
                        {can("credential.manage") && <Button size="sm" variant="ghost" onClick={() => void handleRemoveCredential(credential.id)}>Remove</Button>}
                      </li>
                    ))}
                  </ul>
                )}
              </Section>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
