"use client";

import { Check, Copy, Plug, RefreshCw } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { Badge, Banner, Button, Dialog, EmptyState, Field, Input, Loading, StatusDot, Table, Td, Th, Tr, type Tone } from "@/components/ui";
import { timeAgo } from "@/lib/device-kinds";
import { InfraApiError } from "@/lib/infra-api";
import type { ClientCapability, InfraEnvironment } from "@/lib/infra-types";
import { apiAddressInUse, buildConnectCommand, mcpApi } from "@/lib/mcp-api";
import type { McpClientType, McpConnection, McpConnectionState, McpSetup, McpStatus } from "@/lib/mcp-types";

const CLIENT: Record<McpClientType, { label: string; says: string; after: string }> = {
  "claude-desktop": { label: "Claude Desktop", says: "The Claude app on a Mac or PC.", after: "Quit and reopen Claude Desktop, and TRACE's tools are there." },
  "claude-code": { label: "Claude Code", says: "Claude in a terminal or an editor.", after: "Start a new Claude Code session, and TRACE's tools are there." },
  other: { label: "Another MCP client", says: "Anything else that can start a local MCP server.", after: "The command prints the entry to add to your client's configuration." },
};

/** What a connection may do, as a choice a person makes — not a list of capabilities to tick. */
const ACCESS: { id: "read" | "propose"; label: string; says: string; capabilities: ClientCapability[] }[] = [
  { id: "read", label: "Read only", says: "Sees devices, topology and status. Cannot run, check or change anything. Start here.", capabilities: ["read"] },
  {
    id: "propose",
    label: "Read, check and propose",
    says: "Can also run health checks and read-only diagnostics, read the record, and propose commands and changes. Nothing it proposes runs until a person approves it in TRACE.",
    capabilities: ["read", "history", "probe", "propose"],
  },
];

const STATE: Record<McpConnectionState, { label: string; tone: Tone }> = {
  waiting: { label: "Waiting for the command to be run", tone: "accent" },
  "never-connected": { label: "Never connected", tone: "neutral" },
  connected: { label: "Connected", tone: "ok" },
  expired: { label: "Access expired", tone: "warn" },
  revoked: { label: "Revoked", tone: "danger" },
};

const describeAccess = (capabilities: ClientCapability[]) => (capabilities.includes("propose") ? "Read, check, propose" : capabilities.length === 1 && capabilities[0] === "read" ? "Read only" : capabilities.join(", "));

interface Props {
  organizationId: string | null;
  /** Whether the person signed in administers the organization — the people who may connect a program. */
  administers: boolean;
  environments: InfraEnvironment[];
  /** The environment on screen: what a new connection is offered first. */
  environment: InfraEnvironment;
  /** How often to look for the other end having connected. */
  pollMs?: number;
}

/**
 * Connecting an MCP client — Claude Desktop, Claude Code — to TRACE.
 *
 * One command does it. The person chooses what the client may reach and
 * what it may do there (read only, unless they say otherwise), and gets
 * a command to run on the computer the client is on. No token is ever
 * shown: the command carries a setup code that works once, for a few
 * minutes, and the access it turns into goes straight to that computer.
 *
 * Everything in the command — the address, the certificate authority —
 * comes from this installation as it is actually reached, so the same
 * steps work on a development machine, a container install and a remote
 * server.
 */
export function McpSettingsPanel({ organizationId, administers, environments, environment, pollMs = 3000 }: Props) {
  const [status, setStatus] = useState<McpStatus | null>(null);
  const [connections, setConnections] = useState<McpConnection[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [connecting, setConnecting] = useState(false);
  /** A connection being connected again: its new setup code, and the dialog that shows the command. */
  const [again, setAgain] = useState<McpSetup | null>(null);
  const mine = environments.filter((candidate) => !candidate.organizationId || candidate.organizationId === organizationId);
  const nameOf = (id: string) => mine.find((candidate) => candidate.id === id)?.name ?? "an environment that no longer exists";

  const load = useCallback(() => {
    if (!organizationId || !administers) return Promise.resolve();
    return mcpApi
      .listConnections(organizationId)
      .then(setConnections)
      .catch((err: unknown) => setError(err instanceof InfraApiError ? err.message : "The connections could not be read."));
  }, [organizationId, administers]);

  useEffect(() => {
    mcpApi.getStatus().then(setStatus).catch(() => undefined);
    void load();
  }, [load]);

  async function act(action: () => Promise<unknown>) {
    setError(null);
    try {
      await action();
      await load();
    } catch (err) {
      setError(err instanceof InfraApiError ? err.message : "That did not work.");
    }
  }

  return (
    <div className="space-y-4 text-xs">
      <p className="text-muted">
        Lets Claude see your infrastructure and, if you allow it, propose what to do — using the Claude you already have, not a separate API key. Anything that would change a machine
        waits for a person to approve it here, whatever the client is told.
      </p>

      {status && !status.bridge && (
        <Banner tone="warn" title="This server has nothing to hand to a client yet">
          The connection program has not been built on it. On the server, run <code className="font-mono">npm run bundle --workspace packages/mcp-server</code>. A container install builds it by itself.
        </Banner>
      )}
      {error && <Banner tone="danger">{error}</Banner>}

      {!administers || !organizationId ? (
        <Banner tone="info">Connecting a program to TRACE is done by someone who administers the organization.</Banner>
      ) : (
        <>
          <div className="flex items-center justify-between gap-3">
            <p className="text-faint">Each client gets a connection of its own: limited to the environments you choose, read-only unless you say otherwise, and revocable by itself.</p>
            <Button variant="primary" size="sm" icon={<Plug className="size-3.5" aria-hidden />} onClick={() => setConnecting(true)} disabled={!status?.bridge}>
              Connect a client
            </Button>
          </div>

          {connections === null ? (
            <Loading className="py-6" />
          ) : connections.length === 0 ? (
            <div className="rounded-lg border border-line">
              <EmptyState title="Nothing is connected">Connect Claude Desktop or Claude Code with one command. It takes about a minute.</EmptyState>
            </div>
          ) : (
            <div className="overflow-hidden rounded-lg border border-line">
              <Table label="MCP connections">
                <thead>
                  <tr>
                    <Th>Name</Th>
                    <Th>May</Th>
                    <Th>In</Th>
                    <Th>State</Th>
                    <Th className="w-44"><span className="sr-only">Actions</span></Th>
                  </tr>
                </thead>
                <tbody>
                  {connections.map((connection) => (
                    <Tr key={connection.id}>
                      <Td className="font-medium text-fg">
                        {connection.name}
                        {connection.clientType && <span className="ml-2 font-normal text-faint">{CLIENT[connection.clientType]?.label ?? connection.clientType}</span>}
                      </Td>
                      <Td><Badge tone={connection.capabilities.includes("propose") ? "accent" : "neutral"}>{describeAccess(connection.capabilities)}</Badge></Td>
                      <Td className="max-w-40 truncate">{connection.environmentIds.map(nameOf).join(", ")}</Td>
                      <Td>
                        <StatusDot tone={STATE[connection.state].tone}>{STATE[connection.state].label}</StatusDot>
                        {connection.state === "connected" && (
                          <span className="block pl-3 text-2xs text-faint">
                            {connection.lastSeenAt ? `last seen ${timeAgo(connection.lastSeenAt)}` : "not seen yet"}
                            {connection.lastSeenVersion && status?.bridge && connection.lastSeenVersion !== status.bridge.version ? ` · older program (${connection.lastSeenVersion}) — connect again to update` : ""}
                            {connection.expiresAt ? ` · until ${new Date(connection.expiresAt).toLocaleDateString()}` : ""}
                          </span>
                        )}
                      </Td>
                      <Td className="text-right">
                        {connection.state !== "revoked" && (
                          <>
                            <Button size="sm" variant="ghost" icon={<RefreshCw className="size-3" aria-hidden />} onClick={() => void act(async () => setAgain(await mcpApi.reissue(organizationId, connection.id)))}>
                              Connect again
                            </Button>
                            {/* Revoking is for a connection that works. One that never did, or no longer does, is simply deleted. */}
                            {connection.state === "connected" && (
                              <Button size="sm" variant="ghost" onClick={() => void act(() => mcpApi.revoke(organizationId, connection.id))}>
                                Revoke
                              </Button>
                            )}
                          </>
                        )}
                        {connection.state !== "connected" && (
                          <Button size="sm" variant="ghost" title="Remove it from this list. What it did stays in the record." onClick={() => void act(() => mcpApi.remove(organizationId, connection.id))}>
                            Delete
                          </Button>
                        )}
                      </Td>
                    </Tr>
                  ))}
                </tbody>
              </Table>
            </div>
          )}
        </>
      )}

      {status?.serviceTokenConfigured && (
        <Banner tone="warn" title="A shared service token is also in use">
          It was set up before connections existed. It reaches every environment, belongs to nobody, and never expires{status.readOnly ? " (it is currently limited to reading)" : ""}. Once your clients
          have connections of their own, switch it off on the server: <code className="font-mono">TRACE_MCP_SHARED_TOKEN=off</code>.
        </Banner>
      )}

      {organizationId && status && (
        <>
          <ConnectDialog open={connecting} status={status} organizationId={organizationId} environments={mine} environment={environment} pollMs={pollMs} onClose={() => setConnecting(false)} onChanged={load} />
          <CommandDialog setup={again} status={status} organizationId={organizationId} pollMs={pollMs} onClose={() => setAgain(null)} onChanged={load} title="Connect it again" />
        </>
      )}
    </div>
  );
}

function ConnectDialog({ open, status, organizationId, environments, environment, pollMs, onClose, onChanged }: { open: boolean; status: McpStatus; organizationId: string; environments: InfraEnvironment[]; environment: InfraEnvironment; pollMs: number; onClose: () => void; onChanged: () => Promise<void> }) {
  const [clientType, setClientType] = useState<McpClientType>("claude-desktop");
  const [name, setName] = useState("");
  const [environmentIds, setEnvironmentIds] = useState<Set<string>>(new Set([environment.id]));
  const [access, setAccess] = useState<"read" | "propose">("read");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [setup, setSetup] = useState<McpSetup | null>(null);

  function close() {
    setClientType("claude-desktop");
    setName("");
    setEnvironmentIds(new Set([environment.id]));
    setAccess("read");
    setError(null);
    setSetup(null);
    onClose();
  }

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      setSetup(
        await mcpApi.createConnection(organizationId, {
          name: name.trim() || CLIENT[clientType].label,
          clientType,
          environmentIds: [...environmentIds],
          capabilities: ACCESS.find((choice) => choice.id === access)?.capabilities ?? ["read"],
        }),
      );
      await onChanged();
    } catch (err) {
      setError(err instanceof InfraApiError ? err.message : "The connection could not be made.");
    } finally {
      setBusy(false);
    }
  }

  if (setup) return <CommandDialog setup={setup} status={status} organizationId={organizationId} pollMs={pollMs} onClose={close} onChanged={onChanged} title={`Connect ${CLIENT[clientType].label}`} />;

  return (
    <Dialog open={open} onClose={close} title="Connect a client" description="Choose what it is, where it may go, and what it may do there. You get one command to run." size="md">
      <form onSubmit={handleSubmit} className="space-y-4">
        <fieldset className="space-y-1.5">
          <legend className="text-xs font-medium text-muted">What are you connecting?</legend>
          {(Object.keys(CLIENT) as McpClientType[]).map((candidate) => (
            <label key={candidate} className="flex items-start gap-2 text-xs">
              <input type="radio" name="mcp-client" checked={clientType === candidate} onChange={() => setClientType(candidate)} className="mt-0.5 accent-[var(--color-accent)]" />
              <span><span className="text-fg">{CLIENT[candidate].label}</span> <span className="text-faint">— {CLIENT[candidate].says}</span></span>
            </label>
          ))}
        </fieldset>

        <Field label="Name" optional hint="To tell connections apart later — for example which computer it is on.">
          {(control) => <Input {...control} maxLength={80} value={name} onChange={(e) => setName(e.target.value)} placeholder={`${CLIENT[clientType].label} on my laptop`} />}
        </Field>

        <fieldset className="space-y-1.5">
          <legend className="text-xs font-medium text-muted">Environments it may reach</legend>
          {environments.map((candidate) => (
            <label key={candidate.id} className="flex items-center gap-2 text-xs text-fg">
              <input
                type="checkbox"
                checked={environmentIds.has(candidate.id)}
                onChange={() =>
                  setEnvironmentIds((previous) => {
                    const next = new Set(previous);
                    if (next.has(candidate.id)) next.delete(candidate.id);
                    else next.add(candidate.id);
                    return next;
                  })
                }
                className="accent-[var(--color-accent)]"
              />
              {candidate.name}
            </label>
          ))}
        </fieldset>

        <fieldset className="space-y-1.5">
          <legend className="text-xs font-medium text-muted">What it may do</legend>
          {ACCESS.map((choice) => (
            <label key={choice.id} className="flex items-start gap-2 text-xs">
              <input type="radio" name="mcp-access" checked={access === choice.id} onChange={() => setAccess(choice.id)} className="mt-0.5 accent-[var(--color-accent)]" />
              <span><span className="text-fg">{choice.label}</span> <span className="text-faint">— {choice.says}</span></span>
            </label>
          ))}
          <p className="text-xs text-faint">Whatever is chosen, a program never approves anything, enrolls a credential, or accepts a host&apos;s identity.</p>
        </fieldset>

        {error && <Banner tone="danger">{error}</Banner>}
        <div className="flex justify-end gap-2">
          <Button onClick={close}>Cancel</Button>
          <Button type="submit" variant="primary" busy={busy} disabled={environmentIds.size === 0}>Continue</Button>
        </div>
      </form>
    </Dialog>
  );
}

/**
 * The command, and what happens after it: this watches the connection
 * and says when the client has actually connected — the check is the
 * program on the other computer signing in with what it was just given.
 */
function CommandDialog({ setup, status, organizationId, pollMs, onClose, onChanged, title }: { setup: McpSetup | null; status: McpStatus; organizationId: string; pollMs: number; onClose: () => void; onChanged: () => Promise<void>; title: string }) {
  const [command, setCommand] = useState<string | null | undefined>(undefined);
  const [authorityMissing, setAuthorityMissing] = useState(false);
  const [usesOwnAuthority, setUsesOwnAuthority] = useState(false);
  const [copied, setCopied] = useState(false);
  const [connection, setConnection] = useState<McpConnection | null>(null);
  const setupCode = setup?.setupCode ?? null;
  const connectionId = setup?.connection.id ?? null;
  const clientType: McpClientType = setup?.connection.clientType ?? "other";

  // The command is built from how this installation is actually reached: the address the deployment states, or
  // failing that the one this page is using; and its own certificate authority, if it has one.
  useEffect(() => {
    if (!setupCode) return;
    let current = true;
    void mcpApi.certificateAuthority().then((caPem) => {
      if (!current) return;
      setUsesOwnAuthority(Boolean(caPem));
      // An installation with its own authority, whose certificate cannot be read: a command without it would
      // fail on any computer that has not been told to trust that authority some other way — so none is shown.
      const missing = Boolean(status.ownAuthority) && !caPem;
      setAuthorityMissing(missing);
      if (missing) {
        setCommand(null);
        return;
      }
      setCommand(buildConnectCommand(status, { apiUrl: status.publicApiUrl ?? apiAddressInUse(), setupCode, clientType, caPem }));
    });
    return () => {
      current = false;
    };
  }, [setupCode, status, clientType]);

  // Watch for the other end: once the setup code has been exchanged, the connection shows as connected.
  const connected = connection?.state === "connected" && connection.setupCodeExpiresAt === null && connection.id === connectionId;
  useEffect(() => {
    if (!connectionId || connected) return;
    const timer = setInterval(() => {
      mcpApi
        .listConnections(organizationId)
        .then((all) => setConnection(all.find((candidate) => candidate.id === connectionId) ?? null))
        .catch(() => undefined);
    }, pollMs);
    return () => clearInterval(timer);
  }, [connectionId, organizationId, connected, pollMs]);

  function close() {
    setCommand(undefined);
    setCopied(false);
    setConnection(null);
    void onChanged();
    onClose();
  }

  if (!setup) return null;
  const minutes = Math.round(status.setupCodeTtlSeconds / 60);

  return (
    <Dialog open onClose={close} title={connected ? "Connected" : title} size="lg" footer={<Button variant={connected ? "primary" : "secondary"} onClick={close}>{connected ? "Done" : "Finish later"}</Button>}>
      {connected ? (
        <div className="space-y-3">
          <Banner tone="ok" title={`${setup.connection.name} is connected`}>
            It signed in to TRACE with its own access{connection?.lastSeenVersion ? ` (connection program ${connection.lastSeenVersion})` : ""}. {CLIENT[clientType].after}
          </Banner>
          <p className="text-xs text-faint">Try asking Claude to list your TRACE environments. To stop it at any time, revoke the connection here.</p>
        </div>
      ) : (
        <div className="space-y-3">
          <p className="text-xs text-muted">
            On the computer where {CLIENT[clientType].label === "Another MCP client" ? "the client" : CLIENT[clientType].label} is, open a terminal and paste this. It works once, for {minutes} minutes.
          </p>
          {command === undefined ? (
            <Loading className="py-4" label="Preparing the command…" />
          ) : authorityMissing ? (
            <Banner tone="danger" title="This installation's certificate could not be read">
              TRACE here signs its own certificate, and a client has to be given it — but the proxy is not serving it at /trace-ca.crt. On the server, run <span className="font-mono">./deploy/trace up</span> (it restarts the proxy with its current configuration), then use Connect again. No command is shown, because one without the certificate would not work.
            </Banner>
          ) : command === null ? (
            <Banner tone="danger" title="The command could not be prepared">This installation&apos;s address contains characters that cannot be used safely in a command. Check TRACE_HOSTNAME on the server.</Banner>
          ) : (
            <div className="rounded-md border border-line bg-canvas">
              <pre aria-label="Command to run" className="max-h-56 overflow-auto p-3 font-mono text-2xs break-all whitespace-pre-wrap text-fg">{command}</pre>
              <div className="flex items-center justify-between gap-3 border-t border-line px-3 py-2">
                <span className="text-2xs text-faint">macOS and Linux. On Windows, see the guide in docs/GUIDE.md.</span>
                <Button size="sm" variant="primary" icon={copied ? <Check className="size-3.5" aria-hidden /> : <Copy className="size-3.5" aria-hidden />} onClick={() => void navigator.clipboard?.writeText(command).then(() => setCopied(true))}>
                  {copied ? "Copied" : "Copy command"}
                </Button>
              </div>
            </div>
          )}
          <ul className="list-disc space-y-1 pl-4 text-xs text-faint">
            <li>It downloads the connection program from this TRACE{usesOwnAuthority ? ", verifying every connection against this installation's own certificate authority (it is included in the command)" : " over a verified connection"}.</li>
            <li>The access it receives is kept in a file only you can read on that computer. It is never shown, here or there.</li>
            <li>Before adding TRACE to the client&apos;s configuration, it copies that configuration aside and leaves everything else in it as it was.</li>
          </ul>
          <p role="status" className="flex items-center gap-2 text-xs text-muted">
            <span aria-hidden className="size-1.5 animate-pulse rounded-full bg-accent" />
            Waiting for it to connect…
          </p>
        </div>
      )}
    </Dialog>
  );
}
