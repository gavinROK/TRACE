"use client";

import { useCallback, useEffect, useState } from "react";
import { InfraApiError, infraApi } from "@/lib/infra-api";
import type { AccessRouteState, InfraAccessRoute, InfraCredentialSummary } from "@/lib/infra-types";

/**
 * How TRACE reaches this device, and how much it trusts what answers.
 *
 * One card per route (a protocol, carried directly or by a provider):
 * where requests go, which credential is presented there, what the host
 * proved itself to be, how the last attempt went, and when the trust
 * runs out. Everything a person can decide about a route is here:
 * assign a credential, confirm or reset the host's identity, set an
 * expiry, revoke.
 *
 * A host that answers with a different identity is never accepted: it
 * is shown, with what it presented, until a person says the host really
 * was replaced.
 */
const STATE: Record<AccessRouteState, { label: string; tone: string }> = {
  "identity-changed": { label: "Host identity changed", tone: "border-danger-line bg-danger-soft text-danger" },
  "trust-expired": { label: "Trust expired", tone: "border-warn-line bg-warn-soft text-warn" },
  "credential-withheld": { label: "Credential withheld", tone: "border-warn-line bg-warn-soft text-warn" },
  "needs-credential": { label: "Needs a credential", tone: "border-line-strong bg-panel text-muted" },
  "needs-identity": { label: "Identity not accepted", tone: "border-accent bg-accent-soft text-accent-fg" },
  failing: { label: "Last attempt failed", tone: "border-danger-line bg-danger-soft text-danger" },
  ready: { label: "Ready", tone: "border-ok/40 bg-ok-soft text-ok" },
  untested: { label: "Not contacted yet", tone: "border-line-strong bg-panel text-muted" },
};

const TRUST_CHOICES: { label: string; days: number | null }[] = [
  { label: "No expiry", days: null },
  { label: "30 days", days: 30 },
  { label: "90 days", days: 90 },
  { label: "1 year", days: 365 },
];

const when = (value: string | null) => (value ? new Date(value).toLocaleString() : "never");
/** Enough of a key to compare by eye; the full value is in the title. */
const brief = (fingerprint: string) => (fingerprint.length > 28 ? `${fingerprint.slice(0, 12)}…${fingerprint.slice(-12)}` : fingerprint);

interface AccessRoutesPanelProps {
  environmentId: string;
  deviceId: string;
  /** Bumped by the parent when something that affects routes changed (a credential, the address). */
  refreshKey?: unknown;
  onChanged?: () => void;
}

export function AccessRoutesPanel({ environmentId, deviceId, refreshKey, onChanged }: AccessRoutesPanelProps) {
  const [routes, setRoutes] = useState<InfraAccessRoute[] | null>(null);
  const [credentials, setCredentials] = useState<InfraCredentialSummary[]>([]);
  // Two different things can go wrong and they must not hide each other: the list failing to load, and the
  // server refusing something the person asked for. A refusal stays on screen until the next thing they do —
  // reloading the list afterwards must not wipe the reason away.
  const [loadError, setLoadError] = useState<string | null>(null);
  const [refusal, setRefusal] = useState<string | null>(null);
  const error = refusal ?? loadError;

  const load = useCallback(() => {
    return Promise.all([infraApi.listRoutes(environmentId, deviceId), infraApi.listCredentials(environmentId)])
      .then(([nextRoutes, nextCredentials]) => {
        setRoutes(nextRoutes);
        setCredentials(nextCredentials);
        setLoadError(null);
      })
      .catch((err) => setLoadError(err instanceof Error ? err.message : "Could not load the device's routes"));
  }, [environmentId, deviceId]);

  useEffect(() => {
    load();
  }, [load, refreshKey]);

  const act = useCallback(
    async (routeId: string, action: Parameters<typeof infraApi.routeAction>[3], body?: unknown) => {
      try {
        await infraApi.routeAction(environmentId, deviceId, routeId, action, body);
        setRefusal(null);
        onChanged?.();
      } catch (err) {
        setRefusal(err instanceof InfraApiError || err instanceof Error ? err.message : "That did not work");
      } finally {
        await load();
      }
    },
    [environmentId, deviceId, load, onChanged],
  );

  return (
    <div>
      <h3 className="text-xs font-semibold uppercase tracking-wide text-muted">Management routes</h3>
      {error && (
        <p role="alert" className="mt-2 whitespace-pre-wrap rounded-md border border-danger-line bg-danger-soft p-2 text-2xs text-danger">
          {error}
        </p>
      )}
      {!routes && !error && <p className="mt-1 text-xs text-faint">Loading…</p>}
      {routes && routes.length === 0 && (
        <p className="mt-1 text-xs text-faint">No routes yet. Give the device an address and a management protocol, and TRACE will work out how to reach it.</p>
      )}
      <ul className="mt-2 space-y-2">
        {routes?.map((route) => (
          <RouteCard
            key={route.id}
            route={route}
            candidates={credentials.filter((credential) => credential.protocol === route.protocol && (credential.deviceId === null || credential.deviceId === deviceId))}
            onAct={(action, body) => act(route.id, action, body)}
          />
        ))}
      </ul>
    </div>
  );
}

function RouteCard({
  route,
  candidates,
  onAct,
}: {
  route: InfraAccessRoute;
  candidates: InfraCredentialSummary[];
  onAct: (action: Parameters<typeof infraApi.routeAction>[3], body?: unknown) => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [pasted, setPasted] = useState("");
  const [resetArmed, setResetArmed] = useState(false);
  const state = STATE[route.state];
  const scheme = route.provider === "VENYA" ? "venya" : route.protocol.toLowerCase().replace(/_/g, "-");
  const run = async (action: Parameters<typeof infraApi.routeAction>[3], body?: unknown) => {
    setBusy(true);
    try {
      await onAct(action, body);
    } finally {
      setBusy(false);
      setConfirming(false);
      setResetArmed(false);
      setPasted("");
    }
  };
  const expired = route.state === "trust-expired";

  return (
    <li className="rounded-md border border-line bg-canvas p-2 text-2xs text-muted">
      <div className="flex items-center justify-between gap-2">
        <span className="font-mono text-fg">
          {scheme}://{route.endpoint}
          {route.port ? `:${route.port}` : ""}
        </span>
        <span className={`rounded border px-1.5 py-0.5 text-2xs ${state.tone}`}>{state.label}</span>
      </div>

      {route.state === "identity-changed" && route.lastIdentityMismatchFingerprint && (
        <div role="alert" className="mt-2 rounded border border-danger-line bg-danger-soft p-2 text-danger">
          <p className="font-medium">This host answered with a different identity on {when(route.lastIdentityMismatchAt)}. TRACE refused it and presented nothing.</p>
          <p className="mt-1">
            Recorded: <span className="font-mono" title={route.hostKeyFingerprint ?? ""}>{route.hostKeyFingerprint ? brief(route.hostKeyFingerprint) : "—"}</span>
            <br />
            Presented: <span className="font-mono" title={route.lastIdentityMismatchFingerprint}>{brief(route.lastIdentityMismatchFingerprint)}</span>
          </p>
          <p className="mt-1 text-danger/80">
            Either the host was reinstalled or replaced, or something else is answering at this address. Only if you know the host changed: reset its
            identity below. Nothing is presented on this route until someone looks at what answers and accepts it.
          </p>
        </div>
      )}

      {route.state === "credential-withheld" && (
        <p className="mt-2 text-warn">
          No credential is offered on this route: it was taken off because the device&apos;s address changed before TRACE knew the host&apos;s identity, or a
          person revoked it. Choose one below to use the route again.
        </p>
      )}
      {expired && <p className="mt-2 text-warn">Trust in this route ran out on {when(route.trustExpiresAt)}. Nothing is presented until you renew it below.</p>}
      {route.state === "failing" && route.lastFailureReason && <p className="mt-2 whitespace-pre-wrap text-danger">{route.lastFailureReason}</p>}

      <dl className="mt-2 grid grid-cols-[5.5rem_1fr] gap-x-2 gap-y-1">
        <dt className="text-faint">Credential</dt>
        <dd>
          <select
            aria-label="Credential presented on this route"
            disabled={busy || route.provider === "VENYA"}
            value={route.credential?.id ?? ""}
            onChange={(event) => event.target.value && run("credential", { credentialId: event.target.value })}
            className="w-full rounded border border-line-strong bg-panel px-1 py-0.5 text-fg disabled:opacity-60"
          >
            {!route.credential && <option value="">— none —</option>}
            {candidates.map((credential) => (
              <option key={credential.id} value={credential.id}>
                {credential.label} ({credential.deviceId ? "this device's own" : "shared by the environment"})
              </option>
            ))}
          </select>
          {route.credential?.scope === "environment" && route.provider === "DIRECT" && (
            <span className="text-warn/90">Shared by the whole environment — it is presented to this host too.</span>
          )}
        </dd>

        <dt className="text-faint">Host identity</dt>
        <dd>
          {route.hostIdentity === "unknown" ? (
            <span className="text-muted">
              {route.provider === "VENYA"
                ? "Established by venya for its executors."
                : route.protocol === "SSH"
                  ? "Not accepted yet. Nothing is presented on this route until someone looks at what answers and accepts it — see What TRACE needs, above."
                  : "This kind of route does not carry a host identity."}
            </span>
          ) : (
            <>
              <span className="font-mono" title={route.hostKeyFingerprint ?? ""}>
                {brief(route.hostKeyFingerprint ?? "")}
              </span>{" "}
              {route.hostIdentity === "verified" ? (
                <span className="text-ok">checked against the host by a person</span>
              ) : route.hostIdentity === "accepted" ? (
                <span className="text-muted">accepted by a person ({when(route.hostKeyPinnedAt)}) — not yet checked against the host</span>
              ) : (
                <span className="text-warn">recorded on first contact ({when(route.hostKeyPinnedAt)}) — not yet checked against the host</span>
              )}
            </>
          )}
        </dd>

        <dt className="text-faint">Last contact</dt>
        <dd>
          {route.lastContactAt ? `${when(route.lastContactAt)} — ${route.lastContactOk ? "reached" : "failed"}` : "never"}
        </dd>

        <dt className="text-faint">Trust</dt>
        <dd>
          <select
            aria-label="When trust in this route expires"
            disabled={busy}
            value=""
            onChange={(event) => event.target.value !== "" && run("trust", { days: event.target.value === "null" ? null : Number(event.target.value) })}
            className="rounded border border-line-strong bg-panel px-1 py-0.5 text-fg"
          >
            <option value="">{route.trustExpiresAt ? `${expired ? "expired" : "expires"} ${when(route.trustExpiresAt)} — change…` : "no expiry — change…"}</option>
            {TRUST_CHOICES.map((choice) => (
              <option key={choice.label} value={String(choice.days)}>
                {choice.days === null ? choice.label : `${route.trustExpiresAt ? "Renew for" : "Expire after"} ${choice.label}`}
              </option>
            ))}
          </select>
        </dd>
      </dl>

      {confirming && route.hostKeyFingerprint && (
        <div className="mt-2 rounded border border-line-strong bg-panel p-2">
          <p className="text-muted">
            On the host itself, read its public host key — for example{" "}
            <code className="text-accent-fg">awk &apos;{"{print $2}"}&apos; /etc/ssh/ssh_host_ed25519_key.pub</code> — and paste it here. TRACE confirms it only if it is
            exactly the key it recorded.
          </p>
          <textarea
            aria-label="Host key read from the host itself"
            value={pasted}
            onChange={(event) => setPasted(event.target.value)}
            rows={2}
            className="mt-1 w-full rounded border border-line-strong bg-canvas px-1 py-0.5 font-mono text-2xs text-fg"
          />
          <button
            disabled={busy || pasted.trim().length < 16}
            onClick={() => run("confirm-host-identity", { fingerprint: pasted.trim() })}
            className="mt-1 rounded bg-accent px-2 py-0.5 text-on-accent hover:bg-accent-hover disabled:opacity-50"
          >
            Confirm this identity
          </button>
        </div>
      )}

      <div className="mt-2 flex flex-wrap gap-x-3 gap-y-1 text-muted">
        {(route.hostIdentity === "trusted-on-first-use" || route.hostIdentity === "accepted") && !confirming && (
          <button disabled={busy} onClick={() => setConfirming(true)} className="hover:text-fg disabled:opacity-50">
            Confirm identity…
          </button>
        )}
        {route.hostKeyFingerprint &&
          (resetArmed ? (
            <span className="text-danger">
              Forget this host&apos;s identity? Nothing will be presented on this route until someone looks at what answers and accepts it.{" "}
              <button disabled={busy} onClick={() => run("forget-host-identity")} className="underline hover:text-danger disabled:opacity-50">
                Yes, the host was replaced
              </button>{" "}
              <button onClick={() => setResetArmed(false)} className="underline hover:text-fg">
                Cancel
              </button>
            </span>
          ) : (
            <button disabled={busy} onClick={() => setResetArmed(true)} className="hover:text-fg disabled:opacity-50">
              Reset identity…
            </button>
          ))}
        {route.credential && route.provider === "DIRECT" && (
          <button disabled={busy} onClick={() => run("revoke")} className="hover:text-fg disabled:opacity-50">
            Revoke
          </button>
        )}
      </div>
    </li>
  );
}
