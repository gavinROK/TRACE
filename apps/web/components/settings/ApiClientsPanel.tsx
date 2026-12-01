"use client";

import { Copy, Plus } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { infraApi, InfraApiError } from "@/lib/infra-api";
import type { ApiClientView, ClientCapability, InfraEnvironment } from "@/lib/infra-types";
import { timeAgo } from "@/lib/device-kinds";
import { Badge, Banner, Button, Dialog, EmptyState, Field, Input, Loading, Section, Select, Table, Td, Th, Tr } from "@/components/ui";

const CAPABILITY: Record<ClientCapability, { label: string; says: string }> = {
  read: { label: "Read", says: "See devices, topology, status and metrics." },
  history: { label: "History", says: "Read the audit log and the output of past commands." },
  probe: { label: "Look", says: "Run health checks, fixed read-only diagnostics, and scans of authorized ranges." },
  propose: { label: "Propose", says: "Propose commands and changes. Nothing it proposes runs until a person approves it." },
};

/**
 * Programs that talk to TRACE — an MCP server, a script, the command
 * line. Each gets its own token, limited to the environments and
 * capabilities chosen here, and revocable on its own. A program is
 * never a person: whatever it is given, it cannot approve, enroll a
 * credential, or decide what is trusted.
 */
export function ApiClientsPanel({ organizationId, environments }: { organizationId: string; environments: InfraEnvironment[] }) {
  const [clients, setClients] = useState<ApiClientView[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const mine = environments.filter((environment) => !environment.organizationId || environment.organizationId === organizationId);
  const nameOf = (environmentId: string) => mine.find((environment) => environment.id === environmentId)?.name ?? "an environment that no longer exists";

  const load = useCallback(() => {
    return infraApi
      .listClients(organizationId)
      // Connections made for MCP clients are the same kind of thing, but they are set up and shown under Integrations.
      .then((all) => setClients(all.filter((client) => client.kind !== "mcp")))
      .catch((err: unknown) => setError(err instanceof InfraApiError ? err.message : "The API clients could not be read."));
  }, [organizationId]);

  useEffect(() => {
    void load();
  }, [load]);

  async function revoke(client: ApiClientView) {
    setError(null);
    try {
      await infraApi.revokeClient(organizationId, client.id);
      await load();
    } catch (err) {
      setError(err instanceof InfraApiError ? err.message : "The client could not be revoked.");
    }
  }

  return (
    <Section
      title="API clients"
      description="One per program. Use one for each MCP client instead of sharing a token between them."
      actions={<Button variant="primary" size="sm" icon={<Plus className="size-3.5" aria-hidden />} onClick={() => setCreating(true)}>New client</Button>}
    >
      {error && <Banner tone="danger">{error}</Banner>}
      {clients === null ? (
        <Loading className="py-8" />
      ) : clients.length === 0 ? (
        <div className="rounded-lg border border-line">
          <EmptyState title="No programs have their own token yet">Create one for each program that should reach TRACE. It can be limited to one environment and to reading only.</EmptyState>
        </div>
      ) : (
        <div className="overflow-hidden rounded-lg border border-line">
          <Table label="API clients">
            <thead>
              <tr>
                <Th>Name</Th>
                <Th>May</Th>
                <Th>In</Th>
                <Th>Last used</Th>
                <Th>State</Th>
                <Th className="w-20"><span className="sr-only">Actions</span></Th>
              </tr>
            </thead>
            <tbody>
              {clients.map((client) => (
                <Tr key={client.id}>
                  <Td className="font-medium text-fg">
                    {client.name}
                    <span className="ml-2 font-mono text-2xs font-normal text-faint">{client.tokenPrefix}…</span>
                  </Td>
                  <Td><span className="flex flex-wrap gap-1">{client.capabilities.map((capability) => <Badge key={capability} title={CAPABILITY[capability]?.says}>{CAPABILITY[capability]?.label ?? capability}</Badge>)}</span></Td>
                  <Td className="max-w-48 truncate">{client.environmentIds.map(nameOf).join(", ")}</Td>
                  <Td className="text-faint">{client.lastUsedAt ? timeAgo(client.lastUsedAt) : "Never"}</Td>
                  <Td>{client.revokedAt ? <Badge tone="danger">Revoked</Badge> : !client.usable ? <Badge tone="warn">Expired</Badge> : <Badge tone="ok">Active</Badge>}</Td>
                  <Td>{client.usable && <Button size="sm" variant="ghost" onClick={() => void revoke(client)}>Revoke</Button>}</Td>
                </Tr>
              ))}
            </tbody>
          </Table>
        </div>
      )}
      <CreateClientDialog open={creating} organizationId={organizationId} environments={mine} onClose={() => setCreating(false)} onDone={load} />
    </Section>
  );
}

function CreateClientDialog({ open, organizationId, environments, onClose, onDone }: { open: boolean; organizationId: string; environments: InfraEnvironment[]; onClose: () => void; onDone: () => void }) {
  const [name, setName] = useState("");
  const [capabilities, setCapabilities] = useState<Set<ClientCapability>>(new Set(["read"]));
  const [environmentIds, setEnvironmentIds] = useState<Set<string>>(new Set());
  const [expires, setExpires] = useState("90");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [token, setToken] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  function close() {
    setName("");
    setCapabilities(new Set(["read"]));
    setEnvironmentIds(new Set());
    setExpires("90");
    setToken(null);
    setCopied(false);
    setError(null);
    onClose();
  }
  const toggle = <T,>(set: Set<T>, value: T): Set<T> => {
    const next = new Set(set);
    if (next.has(value)) next.delete(value);
    else next.add(value);
    return next;
  };

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const created = await infraApi.createClient(organizationId, { name: name.trim(), environmentIds: [...environmentIds], capabilities: [...capabilities], expiresInDays: expires === "never" ? undefined : Number(expires) });
      setToken(created.token);
      onDone();
    } catch (err) {
      setError(err instanceof InfraApiError ? err.message : "The client could not be created.");
    } finally {
      setBusy(false);
    }
  }

  if (token) {
    return (
      <Dialog open={open} onClose={close} title="Copy the token now" size="md" footer={<Button variant="primary" onClick={close}>I have copied it</Button>}>
        <div className="space-y-3">
          <p className="text-xs text-muted">This is the only time TRACE shows it. Only a fingerprint of it is stored, so it cannot be shown again — if it is lost, revoke this client and make another.</p>
          <div className="flex gap-2">
            <Input readOnly value={token} aria-label="API client token" className="font-mono text-xs" onFocus={(event) => event.currentTarget.select()} />
            <Button icon={<Copy className="size-3.5" aria-hidden />} onClick={() => void navigator.clipboard?.writeText(token).then(() => setCopied(true))}>{copied ? "Copied" : "Copy"}</Button>
          </div>
          <p className="text-xs text-faint">Give it to the program as its bearer token (for the MCP server: <code className="font-mono">TRACE_MCP_SERVICE_TOKEN</code>). Treat it like a password.</p>
        </div>
      </Dialog>
    );
  }

  return (
    <Dialog open={open} onClose={close} title="New API client" description="A name, where it may go, and what it may do there. Give the least that lets the program do its job." size="md">
      <form onSubmit={handleSubmit} className="space-y-4">
        <Field label="Name" hint="Which program this is — you will want to tell them apart later.">
          {(control) => <Input {...control} required autoFocus maxLength={80} value={name} onChange={(e) => setName(e.target.value)} placeholder="Claude Code on my laptop" />}
        </Field>
        <fieldset className="space-y-1.5">
          <legend className="text-xs font-medium text-muted">Environments it may reach</legend>
          {environments.map((environment) => (
            <label key={environment.id} className="flex items-center gap-2 text-xs text-fg">
              <input type="checkbox" checked={environmentIds.has(environment.id)} onChange={() => setEnvironmentIds((previous) => toggle(previous, environment.id))} className="accent-[var(--color-accent)]" />
              {environment.name}
            </label>
          ))}
        </fieldset>
        <fieldset className="space-y-1.5">
          <legend className="text-xs font-medium text-muted">What it may do</legend>
          {(Object.keys(CAPABILITY) as ClientCapability[]).map((capability) => (
            <label key={capability} className="flex items-start gap-2 text-xs">
              <input type="checkbox" checked={capabilities.has(capability)} onChange={() => setCapabilities((previous) => toggle(previous, capability))} className="mt-0.5 accent-[var(--color-accent)]" />
              <span><span className="text-fg">{CAPABILITY[capability].label}</span> <span className="text-faint">— {CAPABILITY[capability].says}</span></span>
            </label>
          ))}
          <p className="text-xs text-faint">Whatever is chosen, a program never approves anything, enrolls a credential, or accepts a host&apos;s identity.</p>
        </fieldset>
        <Field label="Stops working after">
          {(control) => (
            <Select {...control} value={expires} onChange={(e) => setExpires(e.target.value)}>
              <option value="30">30 days</option>
              <option value="90">90 days</option>
              <option value="365">One year</option>
              <option value="never">Never (until revoked)</option>
            </Select>
          )}
        </Field>
        {error && <Banner tone="danger">{error}</Banner>}
        <div className="flex justify-end gap-2">
          <Button onClick={close}>Cancel</Button>
          <Button type="submit" variant="primary" busy={busy} disabled={!name.trim() || environmentIds.size === 0 || capabilities.size === 0}>Create client</Button>
        </div>
      </form>
    </Dialog>
  );
}
