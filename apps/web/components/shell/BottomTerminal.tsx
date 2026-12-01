"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { infraApi, InfraApiError } from "@/lib/infra-api";
import type { InfraCommandRun, InfraDeviceSummary } from "@/lib/infra-types";
import { X } from "lucide-react";

interface DeviceHint {
  /** A reason the command can't be run at all — disables Run. */
  blocking: string | null;
  /** Guidance that doesn't stop anything. */
  tip: string | null;
  /** The device is driven through a venya executor, not SSH. */
  viaVenya: boolean;
}

const NO_HINT: DeviceHint = { blocking: null, tip: null, viaVenya: false };

/** A pure function of (deviceName, devices) — computed during render,
 * not synced via an effect, since it never needs to "catch up" after
 * the fact; it's always derivable from what's already in props/state. */
function useDeviceHint(deviceName: string, devices: InfraDeviceSummary[]): DeviceHint {
  return useMemo(() => {
    const trimmed = deviceName.trim();
    if (!trimmed) return NO_HINT;
    const device = devices.find((d) => d.name.toLowerCase() === trimmed.toLowerCase());
    if (!device) return { ...NO_HINT, blocking: `No device named "${trimmed}" in this environment.` };

    // The API runs a command over the first of the device's protocols
    // that can run one — mirror that choice so the hint matches.
    const viaVenya = device.managementProtocols.find((p) => p === "SSH" || p === "VENYA_AGENT") === "VENYA_AGENT";
    if (viaVenya) {
      if (device.enrollmentStatus !== "ENROLLED") {
        return {
          blocking: `Device: ${device.name}\nStatus: venya executor not enrolled yet — it hasn't answered a health check.\nOpen Settings → venya and sync once the executor is online.`,
          tip: null,
          viaVenya,
        };
      }
      return {
        blocking: null,
        tip: `venya executor — one command per run, by absolute path (no pipes, ;, && or redirects). It runs in the executor's sandbox, so use it to reach a target:\n--secret <key> -- /usr/bin/sshpass -f /run/secrets/venya/<id> /usr/bin/ssh user@10.0.0.5 uptime`,
        viaVenya,
      };
    }

    if (device.enrollmentStatus !== "ENROLLED" || !device.managementProtocols.includes("SSH")) {
      const missing = device.ipAddresses.length === 0 ? "a management IP address" : "an SSH credential";
      return {
        ...NO_HINT,
        blocking: `Device: ${device.name}\nStatus: Not enrolled for SSH\nManagement address: ${device.ipAddresses[0] ?? "Missing"}\nMissing: ${missing} — open Devices → ${device.name} to configure connectivity.`,
      };
    }
    return NO_HINT;
  }, [deviceName, devices]);
}

const COMMAND_SUGGESTIONS = ["uptime", "df -h", "free -h", "whoami", "systemctl status", "cat /etc/os-release"];
/** venya runs exactly one binary, named by absolute path — no shell. */
const VENYA_COMMAND_SUGGESTIONS = ["/usr/bin/uname -a", "/usr/bin/id", "/usr/bin/env"];

interface BottomTerminalProps {
  environmentId: string;
  devices: InfraDeviceSummary[];
  collapsed: boolean;
  onToggleCollapsed: () => void;
  initialDeviceName?: string;
}

/** Remount this component (the caller passes `key={initialDeviceName}`)
 * when the target device should reset — state here is not kept in sync
 * with props via an effect. */
export function BottomTerminal({ environmentId, devices, collapsed, onToggleCollapsed, initialDeviceName }: BottomTerminalProps) {
  const [deviceName, setDeviceName] = useState(initialDeviceName ?? "");
  const [command, setCommand] = useState("");
  const [history, setHistory] = useState<InfraCommandRun[]>([]);
  // Output TRACE does not keep (a command that used venya secrets): it
  // comes back once, in the reply to the person who ran it, and lives
  // only here — gone when this console is closed or the page reloads.
  const [unstoredOutput, setUnstoredOutput] = useState<Record<string, { stdout: string | null; stderr: string | null }>>({});
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const logRef = useRef<HTMLDivElement>(null);

  const refreshHistory = useCallback(() => {
    return infraApi.listCommandRuns(environmentId, 50).then(setHistory).catch(() => undefined);
  }, [environmentId]);

  useEffect(() => {
    refreshHistory();
  }, [refreshHistory]);

  useEffect(() => {
    if (!collapsed) logRef.current?.scrollTo({ top: logRef.current.scrollHeight });
  }, [history, collapsed]);

  const hint = useDeviceHint(deviceName, devices);

  async function handleRun(event: React.FormEvent) {
    event.preventDefault();
    if (!deviceName.trim() || !command.trim()) return;
    setRunning(true);
    setError(null);
    try {
      const run = await infraApi.execCommand(environmentId, deviceName.trim(), command.trim());
      if (run.id && run.outputStored === false) {
        const runId = run.id;
        setUnstoredOutput((prev) => ({ ...prev, [runId]: { stdout: run.stdout, stderr: run.stderr } }));
      }
      setCommand("");
      await refreshHistory();
    } catch (err) {
      setError(err instanceof InfraApiError ? err.message : "Command failed to run");
    } finally {
      setRunning(false);
    }
  }

  // Closed: nothing is drawn. The sidebar's "Terminal" opens it.
  if (collapsed) return null;

  return (
    <section aria-label="Terminal" className="flex h-72 shrink-0 flex-col border-t border-line bg-canvas">
      <div className="flex h-9 shrink-0 items-center justify-between border-b border-line px-4">
        <h2 className="text-xs font-semibold tracking-wide text-muted uppercase">Terminal</h2>
        <button onClick={onToggleCollapsed} className="flex size-6 items-center justify-center rounded-sm text-faint hover:bg-raised hover:text-fg" aria-label="Close terminal" title="Close terminal">
          <X className="size-3.5" aria-hidden />
        </button>
      </div>

      <div ref={logRef} className="flex-1 overflow-y-auto px-4 py-2 font-mono text-xs">
        {history.length === 0 && <p className="text-faint">Nothing has been run yet. Name a device, type a command, and it runs on that device over its access route — recorded under Activity.</p>}
        {history
          .slice()
          .reverse()
          .map((run, i) => {
            const once = run.id ? unstoredOutput[run.id] : undefined;
            const stdout = once ? once.stdout : run.stdout;
            const stderr = once ? once.stderr : run.stderr;
            return (
              <div key={run.id ?? i} className="mb-2">
                <div className="text-faint">
                  <span className="text-accent-fg" title={run.destination ?? undefined}>
                    {run.targetLabel}
                  </span>{" "}
                  $ {run.command} <StatusTag status={run.status} />
                </div>
                {run.secretBearing && (
                  <p className="text-warn/80">
                    {once
                      ? "This command used venya secrets. Its output is shown here once and is not kept."
                      : "This command used venya secrets, so its output was not kept."}
                  </p>
                )}
                {stdout && <pre className="whitespace-pre-wrap text-muted">{stdout}</pre>}
                {stderr && <pre className="whitespace-pre-wrap text-danger">{stderr}</pre>}
              </div>
            );
          })}
      </div>

      {hint.blocking && (
        <pre className="whitespace-pre-wrap border-t border-line px-4 py-2 font-mono text-2xs text-warn">{hint.blocking}</pre>
      )}
      {hint.tip && <pre className="whitespace-pre-wrap border-t border-line px-4 py-2 font-mono text-2xs text-faint">{hint.tip}</pre>}

      <form onSubmit={handleRun} className="flex gap-2 border-t border-line px-4 py-2">
        <input
          list="trace-device-names"
          value={deviceName}
          onChange={(e) => setDeviceName(e.target.value)}
          placeholder="device"
          aria-label="Device"
          className="w-36 rounded-md border border-line-strong bg-panel px-2 py-1.5 text-xs text-fg outline-none focus:border-accent"
        />
        <datalist id="trace-device-names">
          {devices.map((d) => (
            <option key={d.id} value={d.name} />
          ))}
        </datalist>
        <input
          list="trace-command-suggestions"
          value={command}
          onChange={(e) => setCommand(e.target.value)}
          placeholder={hint.viaVenya ? "/usr/bin/uname -a" : "uptime"}
          aria-label="Command"
          className="flex-1 rounded-md border border-line-strong bg-panel px-2 py-1.5 font-mono text-xs text-fg outline-none focus:border-accent"
        />
        <datalist id="trace-command-suggestions">
          {(hint.viaVenya ? VENYA_COMMAND_SUGGESTIONS : COMMAND_SUGGESTIONS).map((c) => (
            <option key={c} value={c} />
          ))}
        </datalist>
        <button
          type="submit"
          disabled={running || Boolean(hint.blocking)}
          className="rounded-md bg-accent px-3 py-1.5 text-xs font-medium text-on-accent hover:bg-accent-hover disabled:opacity-50"
        >
          {running ? "Running…" : "Run"}
        </button>
      </form>
      {error && <p role="alert" className="px-4 pb-2 text-xs text-danger">{error}</p>}
    </section>
  );
}

const STATUS_COLOR: Record<string, string> = {
  SUCCEEDED: "text-ok",
  FAILED: "text-danger",
  TIMED_OUT: "text-warn",
  CANCELLED: "text-faint",
  INTERRUPTED: "text-warn",
  RUNNING: "text-accent-fg",
  PENDING: "text-faint",
};

function StatusTag({ status }: { status: string }) {
  return <span className={STATUS_COLOR[status] ?? "text-faint"}>[{status.toLowerCase()}]</span>;
}
