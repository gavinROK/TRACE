"use client";

import { useCallback, useEffect, useState } from "react";
import { infraApi, InfraApiError } from "@/lib/infra-api";
import type { SapAttempt, SapAuthMethod, SapPresentedIdentity, SapPromptField, SapStep } from "@/lib/infra-types";

/**
 * "What TRACE needs" — the one next step for a device, and the form for
 * it when the step is something only a person can supply.
 *
 * The server works out the step from recorded state (see the API's
 * infra/sap/sap.service.ts); this renders it. Two things are this
 * component's own responsibility:
 *  - What a person types here is held only until it is submitted, then
 *    dropped — whether or not the server accepted it. It is never put in
 *    a URL, in browser storage, or in an error message.
 *  - For a host nobody has identified yet, the form does not open until
 *    the person has been shown who answers at that address. The identity
 *    they were shown travels with the answer, and the server presents
 *    the credential only to a host that proves it.
 */

interface SapCardProps {
  environmentId: string;
  deviceId: string;
  /** Bumped by the parent when something that affects the step changed. */
  refreshKey?: unknown;
  onChanged?: () => void;
  /** Brings the device's routes into view, for steps that are settled there. */
  onOpenRoutes?: () => void;
}

const STATUS_STYLE: Record<SapStep["status"], { label: string; className: string }> = {
  ready: { label: "Managed", className: "border-ok/40 text-ok" },
  "needs-input": { label: "Needs you", className: "border-accent text-accent-fg" },
  "needs-action": { label: "One click", className: "border-line-strong text-muted" },
  blocked: { label: "Blocked", className: "border-danger-line text-danger" },
};

const BASIS_LABEL: Record<SapStep["identification"]["basis"], string> = {
  observed: "confirmed by signing in",
  inferred: "inferred — not confirmed",
  stated: "set by a person",
  unknown: "nothing observed",
};

export function SapCard({ environmentId, deviceId, refreshKey, onChanged, onOpenRoutes }: SapCardProps) {
  const [step, setStep] = useState<SapStep | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [refusal, setRefusal] = useState<string | null>(null);
  const [attempt, setAttempt] = useState<SapAttempt | null>(null);
  const [busy, setBusy] = useState(false);
  const [identity, setIdentity] = useState<SapPresentedIdentity | null>(null);

  const load = useCallback(() => {
    return infraApi
      .nextStep(environmentId, deviceId)
      .then((next) => {
        setStep(next);
        setLoadError(null);
      })
      .catch((err) => setLoadError(err instanceof Error ? err.message : "Could not work out what this device needs"));
  }, [environmentId, deviceId]);

  // The parent remounts this card (key = device) when another device is selected, so nothing
  // shown or typed for one device can carry over to the next.
  useEffect(() => {
    load();
  }, [load, refreshKey]);

  /** Runs one server-side step. The server's reply carries the new step. */
  const run = useCallback(
    async <T,>(work: () => Promise<T>, onDone?: (result: T) => void) => {
      setBusy(true);
      setRefusal(null);
      try {
        const result = await work();
        onDone?.(result);
        onChanged?.();
      } catch (err) {
        setRefusal(err instanceof InfraApiError || err instanceof Error ? err.message : "That did not work");
      } finally {
        setBusy(false);
        await load();
      }
    },
    [load, onChanged],
  );

  const takeStep = (result: SapStep | { attempt: SapAttempt; step: SapStep }) => {
    if ("attempt" in result) {
      setAttempt(result.attempt);
      setStep(result.step);
    } else {
      setAttempt(null);
      setStep(result);
    }
  };

  if (!step) {
    return (
      <div>
        <h3 className="text-xs font-semibold uppercase tracking-wide text-muted">What TRACE needs</h3>
        <p role={loadError ? "alert" : undefined} className={`mt-1 text-xs ${loadError ? "text-danger" : "text-faint"}`}>
          {loadError ?? "Working it out…"}
        </p>
      </div>
    );
  }

  const status = STATUS_STYLE[step.status];
  const prompt = step.prompt;
  const action = step.action;
  // An identity that was read for a different address is not an identity for this one.
  const shown = identity && prompt?.endpoint === identity.endpoint ? identity : null;

  return (
    <div>
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-xs font-semibold uppercase tracking-wide text-muted">{step.status === "ready" ? "Management" : "What TRACE needs"}</h3>
        <span className={`rounded border px-1.5 py-0.5 text-2xs font-medium ${status.className}`}>{status.label}</span>
      </div>

      <p className="mt-2 text-xs leading-relaxed text-fg">{step.summary}</p>

      <details className="mt-2 text-2xs text-muted">
        <summary className="cursor-pointer select-none">
          Looks like: <span className="text-fg">{step.identification.likely}</span> <span className="text-faint">({BASIS_LABEL[step.identification.basis]})</span>
        </summary>
        {step.identification.evidence.length > 0 ? (
          <ul className="mt-1 list-disc space-y-0.5 pl-4">
            {step.identification.evidence.map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
        ) : (
          <p className="mt-1 pl-4">TRACE has not observed anything about this device yet.</p>
        )}
      </details>

      {attempt && <AttemptResult attempt={attempt} />}
      {refusal && (
        <p role="alert" className="mt-2 whitespace-pre-wrap rounded-md border border-danger-line bg-danger-soft p-2 text-2xs text-danger">
          {refusal}
        </p>
      )}

      {prompt?.kind === "protocol" && (
        <div className="mt-3">
          <p className="text-2xs text-muted">How is this device managed?</p>
          <div className="mt-1.5 flex flex-wrap gap-1.5">
            {(prompt.protocols ?? []).map((option) => (
              <button
                key={option.protocol}
                type="button"
                disabled={busy}
                onClick={() => run(() => infraApi.sapChooseProtocol(environmentId, deviceId, option.protocol), takeStep)}
                className="rounded-md border border-line-strong px-2.5 py-1 text-xs text-fg hover:border-accent disabled:opacity-50"
              >
                {option.label}
                {option.detected && <span className="ml-1 text-2xs text-ok">answers</span>}
              </button>
            ))}
          </div>
        </div>
      )}

      {prompt?.kind === "identity" && (
        <div className="mt-3 rounded-md border border-line bg-canvas p-2 text-2xs">
          {shown ? (
            <>
              <p className="text-muted">
                {shown.endpoint} presents{shown.keyType ? ` a ${shown.keyType} key` : " this key"}:
              </p>
              <p className="mt-1 break-all font-mono text-fg">{shown.sha256}</p>
              <p className="mt-1.5 text-faint">
                If you can, compare it with the host itself (on its console: <code>ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub</code>). Accepting it means TRACE presents this device&apos;s credential to a host
                that proves this identity — and to no other.
              </p>
              <button
                type="button"
                disabled={busy}
                onClick={() => run(() => infraApi.routeAction(environmentId, deviceId, prompt.routeId!, "accept-identity", { fingerprint: shown.presented }))}
                className="mt-2 rounded-md bg-accent px-3 py-1.5 text-xs font-medium text-on-accent hover:bg-accent-hover disabled:opacity-50"
              >
                {busy ? "Working…" : "Accept this identity"}
              </button>
            </>
          ) : (
            <>
              <button
                type="button"
                disabled={busy}
                onClick={() => run(() => infraApi.sapIdentity(environmentId, deviceId, prompt.protocol!), setIdentity)}
                className="rounded-md bg-accent px-3 py-1.5 text-xs font-medium text-on-accent hover:bg-accent-hover disabled:opacity-50"
              >
                {busy ? "Looking…" : `Show who answers at ${prompt.endpoint}`}
              </button>
              <p className="mt-1.5 text-faint">This reads the host&apos;s public key. No username or credential is sent.</p>
            </>
          )}
        </div>
      )}

      {prompt?.kind === "credential" && (
        <CredentialPrompt
          key={`${prompt.routeId}:${prompt.protocol}`}
          step={step}
          busy={busy}
          identity={shown}
          onLook={() => run(() => infraApi.sapIdentity(environmentId, deviceId, prompt.protocol!), setIdentity)}
          onReuse={(credentialId) => run(() => infraApi.routeAction(environmentId, deviceId, prompt.routeId!, "credential", { credentialId }))}
          onAnswer={(method, values) =>
            run(
              () =>
                infraApi.sapAnswer(environmentId, deviceId, {
                  protocol: prompt.protocol!,
                  method,
                  values,
                  hostIdentity: prompt.hostIdentity ? (shown?.presented ?? prompt.hostIdentity.recorded ?? undefined) : undefined,
                }),
              takeStep,
            )
          }
        />
      )}

      {action && (
        <div className="mt-3">
          {action.id === "set-address" ? (
            <p className="text-2xs text-muted">Add an address in the device&apos;s details above.</p>
          ) : (
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                if (action.id === "open-route") onOpenRoutes?.();
                else if (action.id === "probe") run(() => infraApi.sapProbe(environmentId, deviceId), takeStep);
                else run(() => infraApi.sapVerify(environmentId, deviceId), takeStep);
              }}
              className={`rounded-md px-3 py-1.5 text-xs font-medium disabled:opacity-50 ${prompt ? "border border-line-strong text-muted hover:border-faint" : "bg-accent text-on-accent hover:bg-accent-hover"}`}
            >
              {busy ? "Working…" : action.label}
            </button>
          )}
        </div>
      )}

      {step.notes.length > 0 && (
        <ul className="mt-3 space-y-1 text-2xs text-warn/80">
          {step.notes.map((note) => (
            <li key={note}>{note}</li>
          ))}
        </ul>
      )}
    </div>
  );
}

function AttemptResult({ attempt }: { attempt: SapAttempt }) {
  if (attempt.ok) {
    return (
      <p role="status" className="mt-2 rounded-md border border-ok/40 bg-ok-soft p-2 text-2xs text-ok">
        Signed in. TRACE can manage this device now.
      </p>
    );
  }
  const lead: Record<Exclude<SapAttempt, { ok: true }>["kind"], string> = {
    authentication: "The host refused that credential. It was not kept.",
    unreachable: "TRACE could not reach the host. The credential was kept — check the connection again once the host is up.",
    identity: "A different machine answered than the one on record. Nothing was presented to it.",
    unknown: "That did not work.",
  };
  return (
    <div role="alert" className="mt-2 rounded-md border border-danger-line bg-danger-soft p-2 text-2xs text-danger">
      <p>{lead[attempt.kind]}</p>
      {attempt.kind !== "identity" && <p className="mt-1 break-words font-mono text-2xs text-danger/80">{attempt.reason}</p>}
    </div>
  );
}

interface CredentialPromptProps {
  step: SapStep;
  busy: boolean;
  identity: SapPresentedIdentity | null;
  onLook: () => void;
  onReuse: (credentialId: string) => void;
  onAnswer: (method: string, values: Record<string, string>) => void;
}

function CredentialPrompt({ step, busy, identity, onLook, onReuse, onAnswer }: CredentialPromptProps) {
  const prompt = step.prompt!;
  const methods: readonly SapAuthMethod[] = prompt.methods ?? [];
  const [methodId, setMethodId] = useState(methods[0]?.id ?? "");
  const [values, setValues] = useState<Record<string, string>>({});
  const method = methods.find((candidate) => candidate.id === methodId) ?? methods[0];

  const mustLookFirst = Boolean(prompt.hostIdentity?.mustBeSeenFirst) && !identity;
  const mismatch = identity?.matchesRecorded === false;
  const complete = Boolean(method) && method.fields.every((field) => !field.required || (values[field.name] ?? "").trim() !== "");

  function chooseMethod(id: string) {
    // What was typed for one way of signing in is not carried into another.
    setValues({});
    setMethodId(id);
  }

  function submit(event: React.FormEvent) {
    event.preventDefault();
    if (!method || !complete || mustLookFirst || mismatch) return;
    const answer: Record<string, string> = {};
    for (const field of method.fields) if (values[field.name]) answer[field.name] = values[field.name];
    // Dropped from this page the moment it is handed over, whatever the server then says.
    setValues({});
    onAnswer(method.id, answer);
  }

  return (
    <div className="mt-3 space-y-3">
      {(prompt.reuse?.length ?? 0) > 0 && (
        <div>
          <p className="text-2xs text-muted">Use a credential TRACE already holds:</p>
          <div className="mt-1.5 flex flex-wrap gap-1.5">
            {prompt.reuse!.map((credential) => (
              <button
                key={credential.credentialId}
                type="button"
                disabled={busy}
                onClick={() => onReuse(credential.credentialId)}
                className="rounded-md border border-line-strong px-2.5 py-1 text-xs text-fg hover:border-accent disabled:opacity-50"
              >
                {credential.label} <span className="text-2xs text-faint">{credential.scope === "device" ? "this device's own" : "shared by the environment"}</span>
              </button>
            ))}
          </div>
          <p className="mt-1.5 text-2xs text-faint">…or enter a new one for this device:</p>
        </div>
      )}

      {prompt.hostIdentity && (
        <div className="rounded-md border border-line bg-canvas p-2 text-2xs">
          {identity ? (
            <>
              <p className="text-muted">
                {identity.endpoint} presents{identity.keyType ? ` a ${identity.keyType} key` : " this key"}:
              </p>
              <p className="mt-1 break-all font-mono text-fg">{identity.sha256}</p>
              {mismatch ? (
                <p role="alert" className="mt-1.5 text-danger">
                  This is not the identity TRACE has on record for this host. Nothing will be sent. Compare the two under Management routes before going further.
                </p>
              ) : (
                <p className="mt-1.5 text-faint">
                  If you can, compare it with the host itself (on its console: <code>ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub</code>). Either way, what you enter below is presented only to a
                  host that proves this identity.
                </p>
              )}
            </>
          ) : prompt.hostIdentity.mustBeSeenFirst ? (
            <>
              <p className="text-muted">TRACE has never identified the host at {prompt.endpoint}. Look at who answers there before sending it anything.</p>
              <button type="button" disabled={busy} onClick={onLook} className="mt-2 rounded-md bg-accent px-3 py-1.5 text-xs font-medium text-on-accent hover:bg-accent-hover disabled:opacity-50">
                {busy ? "Looking…" : `Show who answers at ${prompt.endpoint}`}
              </button>
              <p className="mt-1.5 text-faint">This reads the host&apos;s public key. No username or credential is sent.</p>
            </>
          ) : (
            <p className="text-muted">
              What you enter is presented only to the identity already on record for {prompt.endpoint}.{" "}
              <button type="button" disabled={busy} onClick={onLook} className="text-accent-fg hover:underline disabled:opacity-50">
                Check who answers now
              </button>
            </p>
          )}
        </div>
      )}

      {!mustLookFirst && !mismatch && method && (
        <form onSubmit={submit} className="space-y-2.5" autoComplete="off">
          {methods.length > 1 && (
            <div role="radiogroup" aria-label={`How to sign in over ${prompt.protocolLabel ?? prompt.protocol}`} className="flex gap-1.5">
              {methods.map((candidate) => (
                <button
                  key={candidate.id}
                  type="button"
                  role="radio"
                  aria-checked={candidate.id === method.id}
                  onClick={() => chooseMethod(candidate.id)}
                  className={`rounded-md border px-2.5 py-1 text-xs ${candidate.id === method.id ? "border-accent text-accent-fg" : "border-line-strong text-muted hover:border-faint"}`}
                >
                  {candidate.label}
                </button>
              ))}
            </div>
          )}
          {method.note && <p className="text-2xs text-warn/80">{method.note}</p>}

          {method.fields.map((field) => (
            <Field key={`${method.id}:${field.name}`} field={field} value={values[field.name] ?? ""} onChange={(value) => setValues((current) => ({ ...current, [field.name]: value }))} />
          ))}

          <button type="submit" disabled={busy || !complete} className="w-full rounded-md bg-accent px-3 py-1.5 text-xs font-medium text-on-accent hover:bg-accent-hover disabled:opacity-50">
            {busy ? "Checking…" : "Store and check"}
          </button>
          <p className="text-2xs text-faint">Stored encrypted, for this device only. TRACE signs in once to prove it works; a credential the host refuses is not kept.</p>
        </form>
      )}
    </div>
  );
}

function Field({ field, value, onChange }: { field: SapPromptField; value: string; onChange: (value: string) => void }) {
  const id = `sap-field-${field.name}`;
  const base = "mt-1 w-full rounded-md border border-line-strong bg-canvas px-2.5 py-1.5 text-xs text-fg outline-none focus:border-accent";
  return (
    <div>
      <label htmlFor={id} className="block text-2xs text-muted">
        {field.label}
        {!field.required && <span className="text-faint"> (optional)</span>}
      </label>
      {field.kind === "choice" ? (
        <select id={id} value={value} onChange={(event) => onChange(event.target.value)} className={base}>
          <option value="">Choose…</option>
          {(field.choices ?? []).map((choice) => (
            <option key={choice} value={choice}>
              {choice}
            </option>
          ))}
        </select>
      ) : field.kind === "secret-multiline" ? (
        <>
          {/* Masked like a password where the browser supports it: a key on screen is a key someone can photograph. */}
          <textarea
            id={id}
            value={value}
            onChange={(event) => onChange(event.target.value)}
            rows={3}
            maxLength={field.maxLength}
            spellCheck={false}
            autoComplete="off"
            autoCapitalize="off"
            autoCorrect="off"
            style={{ WebkitTextSecurity: "disc" } as React.CSSProperties}
            className={`${base} font-mono`}
          />
          <label className="mt-1 inline-block cursor-pointer text-2xs text-accent-fg hover:underline">
            …or choose the key file
            <input
              type="file"
              className="sr-only"
              aria-label={`${field.label} file`}
              onChange={(event) => {
                const file = event.target.files?.[0];
                event.target.value = "";
                if (!file || file.size > field.maxLength) return;
                file.text().then(onChange);
              }}
            />
          </label>
        </>
      ) : (
        <input
          id={id}
          type={field.kind === "secret" ? "password" : "text"}
          value={value}
          onChange={(event) => onChange(event.target.value)}
          placeholder={field.placeholder}
          maxLength={field.maxLength}
          spellCheck={false}
          autoCapitalize="off"
          autoCorrect="off"
          // "new-password" is what stops a browser offering the person's own saved TRACE password for a device.
          autoComplete={field.kind === "secret" ? "new-password" : "off"}
          className={base}
        />
      )}
      {field.help && <p className="mt-0.5 text-2xs text-faint">{field.help}</p>}
    </div>
  );
}
