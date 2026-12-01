"use client";

import { useCallback, useEffect, useState } from "react";
import { InfraApiError } from "@/lib/infra-api";
import { venyaApi } from "@/lib/venya-api";
import type { VenyaConnectRequest, VenyaExecutorStatus, VenyaSecretInfo, VenyaStatus, VenyaSyncResult } from "@/lib/venya-types";

interface VenyaSettingsPanelProps {
  environmentId: string;
  /** Called after anything that can change inventory or stored credentials. */
  onChanged?: () => void;
}

type Busy = "connect" | "sync" | "disconnect" | null;

/**
 * venya is an optional, agent-based way for TRACE to reach machines: a
 * venya executor runs each command in a sandbox and injects secrets
 * TRACE never sees. This panel only manages TRACE's *session* with a
 * venya core — a session a person authorized with a hardware key
 * (`venya login`), which venya ends after a few hours no matter what.
 * TRACE never renews it by itself, so "expired" here is a normal state
 * with one fix: log in again and reconnect.
 *
 * The session token is never shown: the API has no route that returns
 * it. The recommended way to connect doesn't even send one — TRACE's
 * server adopts the session the venya CLI saved on its own machine.
 */
export function VenyaSettingsPanel({ environmentId, onChanged }: VenyaSettingsPanelProps) {
  const [status, setStatus] = useState<VenyaStatus | null>(null);
  const [secrets, setSecrets] = useState<VenyaSecretInfo[] | null>(null);
  const [busy, setBusy] = useState<Busy>(null);
  const [error, setError] = useState<string | null>(null);
  const [lastSync, setLastSync] = useState<VenyaSyncResult | null>(null);

  const load = useCallback(() => {
    return venyaApi
      .getStatus(environmentId)
      .then((next) => {
        setStatus(next);
        if (next.state !== "active") {
          setSecrets(null);
          return;
        }
        // Secret names are a convenience; failing to list them never
        // hides the connection status above.
        return venyaApi
          .listSecrets(environmentId)
          .then(setSecrets)
          .catch(() => setSecrets(null));
      })
      .catch((err: unknown) => setError(describe(err, "Failed to load venya status")));
  }, [environmentId]);

  useEffect(() => {
    load();
  }, [load]);

  async function handleConnect(request: VenyaConnectRequest): Promise<boolean> {
    setBusy("connect");
    setError(null);
    try {
      const result = await venyaApi.connect(environmentId, request);
      setLastSync(result.inventory);
      // Connected, but the executors could not be mirrored: say so —
      // "Sync executors" is the way to try again.
      if (result.inventoryError) setError(result.inventoryError);
      await load();
      onChanged?.();
      return true;
    } catch (err) {
      setError(describe(err, "Could not connect to venya"));
      return false;
    } finally {
      setBusy(null);
    }
  }

  async function handleSync() {
    setBusy("sync");
    setError(null);
    try {
      setLastSync(await venyaApi.sync(environmentId));
      onChanged?.();
    } catch (err) {
      setError(describe(err, "Could not sync venya executors"));
    } finally {
      // Also picks up a session that turned out to have expired.
      await load();
      setBusy(null);
    }
  }

  async function handleDisconnect() {
    if (
      !window.confirm(
        "Disconnect venya? TRACE will forget the stored session. venya devices stay in inventory and read UNKNOWN until you connect again.",
      )
    ) {
      return;
    }
    setBusy("disconnect");
    setError(null);
    try {
      await venyaApi.disconnect(environmentId);
      setLastSync(null);
      await load();
      onChanged?.();
    } catch (err) {
      setError(describe(err, "Could not disconnect venya"));
    } finally {
      setBusy(null);
    }
  }

  if (!status) {
    return <p className="mt-1 text-xs text-faint">{error ?? "Loading…"}</p>;
  }

  return (
    <div className="space-y-3 text-xs">
      <p className="text-muted">
        Optional. A venya executor is an agent on a machine you control: it runs each command in a sandbox and hands it secrets
        that never reach TRACE. Connect TRACE to your venya core and its executors appear as devices you can check, diagnose,
        and run commands on — through the same approvals and audit log as everything else.
      </p>

      <div className="rounded-md border border-line bg-panel p-3">
        <div className="flex items-start justify-between gap-3">
          <StatusLine status={status} />
          {status.state !== "not_connected" && (
            <div className="flex shrink-0 gap-3">
              {status.state === "active" && (
                <button onClick={handleSync} disabled={busy !== null} className="text-accent-fg hover:text-accent-fg disabled:opacity-50">
                  {busy === "sync" ? "Syncing…" : "Sync executors"}
                </button>
              )}
              {status.state === "unreachable" && (
                <button onClick={() => void load()} disabled={busy !== null} className="text-accent-fg hover:text-accent-fg disabled:opacity-50">
                  Retry
                </button>
              )}
              <button onClick={handleDisconnect} disabled={busy !== null} className="text-danger hover:text-danger disabled:opacity-50">
                {busy === "disconnect" ? "Disconnecting…" : "Disconnect"}
              </button>
            </div>
          )}
        </div>

        {status.state === "active" && <ExecutorList executors={status.executors ?? []} />}
        {lastSync && <SyncSummary result={lastSync} />}
        {error && <p className="mt-2 text-danger">{error}</p>}
      </div>

      {(status.state === "not_connected" || status.state === "expired") && (
        <ConnectForm reconnecting={status.state === "expired"} busy={busy === "connect"} onConnect={handleConnect} />
      )}

      {status.state === "active" && secrets && <SecretList secrets={secrets} />}

      <p className="text-faint">
        A venya session is authorized by a person with a hardware security key and ends after a few hours (four by default).
        TRACE cannot extend it past that and never tries to — when it ends, this panel says so and waits for you. An AI assistant or MCP
        client can read this status but can never connect, sync, or disconnect venya.
      </p>
    </div>
  );
}

function StatusLine({ status }: { status: VenyaStatus }) {
  if (status.state === "not_connected") {
    return <p className="text-muted">● Not connected</p>;
  }
  if (status.state === "active") {
    return (
      <p className="text-ok">
        ● Connected <span className="text-faint">— {status.serverUrl}</span>
      </p>
    );
  }
  if (status.state === "expired") {
    return (
      <div>
        <p className="text-warn">
          ● Session expired <span className="text-faint">— {status.serverUrl}</span>
        </p>
        <p className="mt-1 text-muted">
          Run <code className="text-accent-fg">venya login</code> on the machine TRACE runs on, then reconnect below. venya
          devices read UNKNOWN until you do.
        </p>
      </div>
    );
  }
  return (
    <div>
      <p className="text-danger">
        ● venya core not answering <span className="text-faint">— {status.serverUrl}</span>
      </p>
      {status.detail && <p className="mt-1 text-muted">{status.detail}</p>}
    </div>
  );
}

function ExecutorList({ executors }: { executors: VenyaExecutorStatus[] }) {
  if (executors.length === 0) {
    return (
      <p className="mt-2 text-faint">
        No executors are enrolled in this venya core yet — enroll one with venya, then sync.
      </p>
    );
  }
  return (
    <ul className="mt-2 space-y-1">
      {executors.map((executor) => (
        <li key={executor.id} className="flex items-center justify-between gap-3 rounded bg-canvas px-2 py-1.5">
          <span className="min-w-0 truncate">
            <span className={executor.online ? "text-ok" : "text-faint"}>●</span>{" "}
            <span className="font-mono text-fg">{executor.id}</span>
            {executor.hostname && executor.hostname !== executor.id && <span className="text-faint"> ({executor.hostname})</span>}
            {executor.status !== "active" && <span className="text-warn"> · {executor.status}</span>}
          </span>
          <span className="shrink-0 text-2xs text-faint">
            {executor.online
              ? "online"
              : executor.lastHeartbeat
                ? `last seen ${new Date(executor.lastHeartbeat).toLocaleString()}`
                : "never seen"}
            {" · "}
            {executor.deviceId ? "in inventory" : "not imported"}
          </span>
        </li>
      ))}
    </ul>
  );
}

function SyncSummary({ result }: { result: VenyaSyncResult }) {
  const parts = [
    `${result.discovered} executor${result.discovered === 1 ? "" : "s"} found`,
    `${result.imported.length} imported`,
    `${result.enrolled.length} enrolled`,
  ];
  if (result.notOnline.length > 0) parts.push(`${result.notOnline.length} not online`);
  return (
    <div className="mt-2 border-t border-line pt-2 text-2xs text-muted">
      <p>Last sync: {parts.join(" · ")}.</p>
      {result.notOnline.length > 0 && (
        <p className="mt-0.5">
          Not online (left un-enrolled until a health check succeeds): <span className="font-mono">{result.notOnline.join(", ")}</span>
        </p>
      )}
      {result.conflicts.length > 0 && (
        <p className="mt-0.5 text-warn">
          Skipped — a non-venya device already uses this name: <span className="font-mono">{result.conflicts.join(", ")}</span>
        </p>
      )}
      {result.skipped.length > 0 && (
        <p className="mt-0.5">
          Not imported: <span className="font-mono">{result.skipped.map((s) => `${s.executorId} (${s.reason})`).join(", ")}</span>
        </p>
      )}
      {result.noLongerActive.length > 0 && (
        <p className="mt-0.5 text-warn">
          No longer active in venya (their devices were re-checked): <span className="font-mono">{result.noLongerActive.join(", ")}</span>
        </p>
      )}
      {result.failed.length > 0 && (
        <p className="mt-0.5 text-danger">
          Could not be imported: <span className="font-mono">{result.failed.map((f) => `${f.executorId} (${f.reason})`).join(", ")}</span>
        </p>
      )}
    </div>
  );
}

function SecretList({ secrets }: { secrets: VenyaSecretInfo[] }) {
  return (
    <details className="rounded-md border border-line bg-panel p-3">
      <summary className="cursor-pointer text-muted">
        Secrets venya can inject <span className="text-faint">— {secrets.length}, names only; TRACE never sees a value</span>
      </summary>
      {secrets.length === 0 ? (
        <p className="mt-2 text-faint">None stored in venya yet.</p>
      ) : (
        <ul className="mt-2 space-y-1">
          {secrets.map((secret) => (
            <li key={secret.id} className="flex items-center justify-between gap-3 rounded bg-canvas px-2 py-1.5">
              <span className="font-mono text-fg">{secret.key}</span>
              <span className="text-2xs text-faint">
                {[secret.purpose, secret.username && `user ${secret.username}`, secret.executor && `for ${secret.executor}`, `id ${secret.id}`]
                  .filter(Boolean)
                  .join(" · ")}
              </span>
            </li>
          ))}
        </ul>
      )}
      <p className="mt-2 text-faint">
        To use one from the console on a venya device, put <code className="text-accent-fg">--secret &lt;key&gt; --</code> in
        front of the command. venya writes the value to <code className="text-accent-fg">/run/secrets/venya/&lt;id&gt;</code>{" "}
        for that one run and removes exact copies of it from the output — a command that prints the value in another form
        (encoded, split up) is not caught, so only run commands that use a secret, not ones that display it.
      </p>
    </details>
  );
}

function ConnectForm({
  reconnecting,
  busy,
  onConnect,
}: {
  reconnecting: boolean;
  busy: boolean;
  onConnect: (request: VenyaConnectRequest) => Promise<boolean>;
}) {
  const [manual, setManual] = useState(false);
  const [serverUrl, setServerUrl] = useState("");
  const [accessToken, setAccessToken] = useState("");
  const [caCertPath, setCaCertPath] = useState("");

  const ca = caCertPath.trim() || undefined;

  async function handleManualSubmit(event: React.FormEvent) {
    event.preventDefault();
    if (!serverUrl.trim() || !accessToken.trim()) return;
    const connected = await onConnect({ serverUrl: serverUrl.trim(), accessToken: accessToken.trim(), caCertPath: ca });
    // The token is dropped from this page's memory either way; on
    // failure it has to be pasted again rather than linger in a field.
    setAccessToken("");
    if (connected) setServerUrl("");
  }

  return (
    <div className="space-y-3 rounded-md border border-line bg-panel p-3">
      <div>
        <p className="text-muted">{reconnecting ? "Reconnect" : "Connect"} using this machine&apos;s venya login</p>
        <p className="mt-1 text-faint">
          In a terminal on the machine TRACE runs on, run <code className="text-accent-fg">venya login</code> and touch your
          security key. TRACE then picks up that session directly — nothing is pasted, and the token never passes through this
          browser.
        </p>
        <button
          onClick={() => void onConnect({ useLocalCliSession: true, caCertPath: ca })}
          disabled={busy}
          className="mt-2 rounded-md bg-accent px-3 py-1.5 font-medium text-on-accent hover:bg-accent-hover disabled:opacity-50"
        >
          {busy ? "Connecting…" : reconnecting ? "Reconnect" : "Connect"}
        </button>
      </div>

      <div className="border-t border-line pt-2">
        <button onClick={() => setManual((value) => !value)} className="text-accent-fg hover:text-accent-fg">
          {manual ? "Hide manual setup" : "venya runs somewhere else? Enter a server URL and token instead"}
        </button>

        {manual && (
          <form onSubmit={handleManualSubmit} className="mt-2 space-y-2">
            <div>
              <label className="block text-2xs uppercase tracking-wide text-faint">venya core URL</label>
              <input
                value={serverUrl}
                onChange={(e) => setServerUrl(e.target.value)}
                placeholder="https://venya.example.lan:8443"
                autoComplete="off"
                className="mt-1 w-full rounded-md border border-line-strong bg-canvas px-2 py-1.5 text-fg outline-none focus:border-accent"
              />
              <p className="mt-1 text-2xs text-faint">Must be https:// unless venya runs on this same machine.</p>
            </div>
            <div>
              <label className="block text-2xs uppercase tracking-wide text-faint">Access token</label>
              <input
                type="password"
                autoComplete="off"
                value={accessToken}
                onChange={(e) => setAccessToken(e.target.value)}
                className="mt-1 w-full rounded-md border border-line-strong bg-canvas px-2 py-1.5 text-fg outline-none focus:border-accent"
              />
              <p className="mt-1 text-2xs text-faint">
                From a current <code className="text-accent-fg">venya login</code>. Stored encrypted on the TRACE machine
                (AES-256-GCM) and never sent back to the browser.
              </p>
            </div>
            <button
              type="submit"
              disabled={busy || !serverUrl.trim() || !accessToken.trim()}
              className="rounded-md bg-raised px-3 py-1.5 font-medium text-fg hover:bg-raised-strong disabled:opacity-50"
            >
              {busy ? "Connecting…" : "Connect with token"}
            </button>
          </form>
        )}
      </div>

      <div className="border-t border-line pt-2">
        <label className="block text-2xs uppercase tracking-wide text-faint">CA certificate path — optional</label>
        <input
          value={caCertPath}
          onChange={(e) => setCaCertPath(e.target.value)}
          placeholder="~/.config/venya-ca.crt"
          autoComplete="off"
          className="mt-1 w-full rounded-md border border-line-strong bg-canvas px-2 py-1.5 text-fg outline-none focus:border-accent"
        />
        <p className="mt-1 text-2xs text-faint">
          Only if your venya core uses its own certificate authority and TRACE can&apos;t find it: a file path on the TRACE
          machine. Left blank, TRACE uses <code className="text-accent-fg">VENYA_CA_CERT</code>, then{" "}
          <code className="text-accent-fg">~/.config/venya-ca.crt</code>, then the system&apos;s trusted authorities.
          Certificate checking is never turned off.
        </p>
      </div>
    </div>
  );
}

function describe(error: unknown, fallback: string): string {
  return error instanceof InfraApiError || error instanceof Error ? error.message : fallback;
}
