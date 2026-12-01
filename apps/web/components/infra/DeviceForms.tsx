"use client";

import { useState } from "react";
import { infraApi, InfraApiError } from "@/lib/infra-api";
import type { CredentialEnrollmentSessionSummary, InfraDeviceCategory, InfraDeviceDetail, InfraManagementProtocol } from "@/lib/infra-types";
import { KIND_LABEL, KINDS } from "@/lib/device-kinds";

/**
 * The forms a device's settings and credentials are edited with. What
 * someone types into a credential form is sent once, straight to
 * TRACE's API, and kept nowhere in the browser.
 */
const PROTOCOLS: InfraManagementProtocol[] = ["SSH", "PROXMOX_API", "SNMP_V3", "VENDOR_API", "WINDOWS_WINRM", "DOCKER_API"];

export function DeviceEditForm({
  environmentId,
  device,
  onSaved,
}: {
  environmentId: string;
  device: InfraDeviceDetail;
  onSaved: () => void;
}) {
  const [name, setName] = useState(device.name);
  const [category, setCategory] = useState(device.category);
  const [manufacturer, setManufacturer] = useState(device.manufacturer ?? "");
  const [model, setModel] = useState(device.model ?? "");
  const [ip, setIp] = useState(device.ipAddresses.join(", "));
  const [mac, setMac] = useState(device.macAddresses.join(", "));
  const [port, setPort] = useState(device.managementPort ? String(device.managementPort) : "");
  const [protocols, setProtocols] = useState<Set<InfraManagementProtocol>>(new Set(device.managementProtocols));
  const [tags, setTags] = useState(device.tags.join(", "));
  const [notes, setNotes] = useState(device.notes ?? "");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  function toggleProtocol(p: InfraManagementProtocol) {
    setProtocols((prev) => {
      const next = new Set(prev);
      if (next.has(p)) next.delete(p);
      else next.add(p);
      return next;
    });
  }

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    setSaving(true);
    setError(null);
    try {
      await infraApi.updateDevice(environmentId, device.id, {
        name,
        category,
        manufacturer: manufacturer || undefined,
        model: model || undefined,
        ipAddresses: splitList(ip),
        macAddresses: splitList(mac),
        managementPort: port ? Number(port) : undefined,
        managementProtocols: [...protocols],
        tags: splitList(tags),
        notes: notes || undefined,
      });
      onSaved();
    } catch (err) {
      setError(err instanceof InfraApiError ? err.message : "Failed to save");
    } finally {
      setSaving(false);
    }
  }

  return (
    <form onSubmit={handleSubmit} className="mt-4 space-y-3 text-xs">
      <LabeledInput label="Display name" value={name} onChange={setName} />
      <div>
        <label className="block text-2xs uppercase tracking-wide text-faint">Device type</label>
        <select
          value={category}
          onChange={(e) => setCategory(e.target.value as InfraDeviceCategory)}
          className="mt-1 w-full rounded-md border border-line-strong bg-canvas px-2 py-1.5 text-fg"
        >
          {KINDS.map((kind) => (
            <option key={kind} value={kind}>{KIND_LABEL[kind]}</option>
          ))}
        </select>
      </div>
      <LabeledInput label="Manufacturer" value={manufacturer} onChange={setManufacturer} />
      <LabeledInput label="Model" value={model} onChange={setModel} />
      <LabeledInput label="Management IP / hostname(s) — comma separated" value={ip} onChange={setIp} placeholder="192.168.0.70" />
      <LabeledInput label="MAC address(es) — comma separated" value={mac} onChange={setMac} />
      <LabeledInput label="Management port" value={port} onChange={setPort} placeholder="e.g. 22, 8006, 161" />
      <div>
        <label className="block text-2xs uppercase tracking-wide text-faint">Management protocols</label>
        <div className="mt-1 flex flex-wrap gap-2">
          {PROTOCOLS.map((p) => (
            <label key={p} className="flex items-center gap-1 text-muted">
              <input type="checkbox" checked={protocols.has(p)} onChange={() => toggleProtocol(p)} />
              {p}
            </label>
          ))}
        </div>
      </div>
      <LabeledInput label="Tags — comma separated" value={tags} onChange={setTags} />
      <div>
        <label className="block text-2xs uppercase tracking-wide text-faint">Notes</label>
        <textarea
          value={notes}
          onChange={(e) => setNotes(e.target.value)}
          rows={2}
          className="mt-1 w-full rounded-md border border-line-strong bg-canvas px-2 py-1.5 text-fg"
        />
      </div>
      {error && <p className="text-danger">{error}</p>}
      <button
        type="submit"
        disabled={saving}
        className="w-full rounded-md bg-accent px-3 py-1.5 font-medium text-on-accent hover:bg-accent-hover disabled:opacity-50"
      >
        {saving ? "Saving…" : "Save configuration"}
      </button>
      <p className="text-2xs text-faint">
        Changing the address here changes what TRACE connects to — it never reconfigures the real device.
      </p>
    </form>
  );
}

export function CredentialsSection({
  environmentId,
  deviceId,
  credentials,
  enrollmentSession,
  onChanged,
}: {
  environmentId: string;
  deviceId: string;
  credentials: InfraDeviceDetail["credentials"];
  enrollmentSession: CredentialEnrollmentSessionSummary | null;
  onChanged: () => void;
}) {
  const [adding, setAdding] = useState(false);

  async function handleRemove(credentialId: string) {
    await infraApi.deleteCredential(environmentId, credentialId);
    onChanged();
  }

  const activeSession = enrollmentSession?.status === "AUTHORIZED" ? enrollmentSession : null;

  return (
    <div>
      <div className="flex items-center justify-between">
        <div className="text-xs uppercase tracking-wide text-faint">Credentials</div>
        <button onClick={() => setAdding((v) => !v)} className="text-xs text-accent-fg hover:text-accent-fg">
          {adding ? "Cancel" : "+ Add credential"}
        </button>
      </div>
      {credentials.length === 0 && !adding && <p className="mt-1 text-xs text-faint">None enrolled.</p>}
      <ul className="mt-1 space-y-1">
        {credentials.map((c) => (
          <li key={c.id} className="flex items-center justify-between text-xs text-muted">
            <span>{c.label} <span className="text-faint">({c.protocol})</span></span>
            <button onClick={() => handleRemove(c.id)} className="text-danger hover:text-danger">
              Remove
            </button>
          </li>
        ))}
      </ul>

      {activeSession && (
        <EnrollmentSessionPanel
          environmentId={environmentId}
          session={activeSession}
          onCompleted={onChanged}
          onCancelled={onChanged}
        />
      )}

      {adding && (
        <CredentialForm
          environmentId={environmentId}
          deviceId={deviceId}
          onSaved={() => {
            setAdding(false);
            onChanged();
          }}
        />
      )}
    </div>
  );
}

/** TRACE v0.5: shown only while a human-approved, time-boxed enrollment
 * window is open. The protocol is fixed to whatever the approver
 * authorized — never re-selectable here — so this form cannot attach
 * the credential to a protocol nobody approved. Submitting calls
 * `completeCredentialEnrollmentSession`, the one route that can turn
 * this window into a real `InfraCredential`; it is also the only place
 * in this whole flow a secret value exists in the browser's memory at
 * all, and it goes straight from here to TRACE's own API, never
 * through Claude or MCP. */
function EnrollmentSessionPanel({
  environmentId,
  session,
  onCompleted,
  onCancelled,
}: {
  environmentId: string;
  session: CredentialEnrollmentSessionSummary;
  onCompleted: () => void;
  onCancelled: () => void;
}) {
  const [cancelling, setCancelling] = useState(false);
  const minutes = Math.floor(session.secondsRemaining / 60);
  const seconds = String(session.secondsRemaining % 60).padStart(2, "0");

  async function handleCancel() {
    setCancelling(true);
    try {
      await infraApi.cancelCredentialEnrollmentSession(environmentId, session.id);
      onCancelled();
    } finally {
      setCancelling(false);
    }
  }

  return (
    <div className="mt-3 rounded-md border border-warn-line bg-warn-soft p-3 text-xs">
      <div className="flex items-center justify-between">
        <div className="font-medium text-warn">
          Claude requested a {session.protocol} credential{session.label ? ` ("${session.label}")` : ""}
        </div>
        <span className="font-mono text-warn">{minutes}:{seconds}</span>
      </div>
      <p className="mt-1 text-muted">
        Approved just now — type the value below before this window closes. It is never sent to Claude.
      </p>
      <CredentialForm
        environmentId={environmentId}
        deviceId={session.deviceId}
        lockedProtocol={session.protocol}
        defaultLabel={session.label ?? ""}
        onSaved={onCompleted}
        onSubmitCredential={(dto) => infraApi.completeCredentialEnrollmentSession(environmentId, session.id, dto)}
      />
      <button
        onClick={handleCancel}
        disabled={cancelling}
        className="mt-2 text-warn hover:text-warn disabled:opacity-50"
      >
        {cancelling ? "Cancelling…" : "Cancel this window"}
      </button>
    </div>
  );
}

function CredentialForm({
  environmentId,
  deviceId,
  lockedProtocol,
  defaultLabel,
  onSaved,
  onSubmitCredential,
}: {
  environmentId: string;
  deviceId: string;
  /** When set, this form was opened from an authorized enrollment
   * session — the protocol is fixed to what was approved and cannot
   * be changed here. */
  lockedProtocol?: InfraManagementProtocol;
  defaultLabel?: string;
  onSaved: () => void;
  /** Overrides where the credential is actually written — used by
   * `EnrollmentSessionPanel` to call `completeCredentialEnrollmentSession`
   * instead of `createCredential`. Defaults to the normal manual-add path. */
  onSubmitCredential?: (dto: { label: string; payload: Record<string, unknown> }) => Promise<unknown>;
}) {
  const [label, setLabel] = useState(defaultLabel ?? "");
  const [protocol, setProtocol] = useState<InfraManagementProtocol>(lockedProtocol ?? "SSH");
  const [fields, setFields] = useState<Record<string, string>>({});
  const [allowSelfSigned, setAllowSelfSigned] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  function setField(key: string, value: string) {
    setFields((prev) => ({ ...prev, [key]: value }));
  }

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    setSaving(true);
    setError(null);
    try {
      const payload: Record<string, unknown> = { ...fields };
      if (protocol === "PROXMOX_API") payload.allowSelfSigned = allowSelfSigned;
      if (onSubmitCredential) {
        await onSubmitCredential({ label, payload });
      } else {
        await infraApi.createCredential(environmentId, { label, protocol, deviceId, payload });
      }
      onSaved();
    } catch (err) {
      setError(err instanceof InfraApiError ? err.message : "Failed to save credential");
    } finally {
      setSaving(false);
    }
  }

  return (
    <form onSubmit={handleSubmit} className="mt-3 space-y-2 rounded-md border border-line bg-canvas p-3 text-xs">
      <LabeledInput label="Label" value={label} onChange={setLabel} placeholder="e.g. beelink-ssh" />
      <div>
        <label className="block text-2xs uppercase tracking-wide text-faint">Protocol</label>
        {lockedProtocol ? (
          <p className="mt-1 text-muted">{lockedProtocol} <span className="text-faint">(set by the approved request — fixed)</span></p>
        ) : (
          <select
            value={protocol}
            onChange={(e) => { setProtocol(e.target.value as InfraManagementProtocol); setFields({}); }}
            className="mt-1 w-full rounded-md border border-line-strong bg-panel px-2 py-1.5 text-fg"
          >
            <option value="SSH">SSH</option>
            <option value="PROXMOX_API">Proxmox API</option>
            <option value="SNMP_V3">SNMPv3</option>
          </select>
        )}
      </div>

      {protocol === "SSH" && (
        <>
          <LabeledInput label="Username" value={fields.username ?? ""} onChange={(v) => setField("username", v)} />
          <LabeledInput label="Password" value={fields.password ?? ""} onChange={(v) => setField("password", v)} type="password" />
          <div>
            <label className="block text-2xs uppercase tracking-wide text-faint">Private key (alternative to password)</label>
            <textarea
              value={fields.privateKey ?? ""}
              onChange={(e) => setField("privateKey", e.target.value)}
              rows={2}
              className="mt-1 w-full rounded-md border border-line-strong bg-panel px-2 py-1.5 font-mono text-2xs text-fg"
            />
          </div>
        </>
      )}

      {protocol === "PROXMOX_API" && (
        <>
          <p className="text-faint">Use an API token (recommended) or username/password.</p>
          <LabeledInput label="Token user (e.g. root@pam)" value={fields.tokenUser ?? ""} onChange={(v) => setField("tokenUser", v)} />
          <LabeledInput label="Token ID" value={fields.tokenId ?? ""} onChange={(v) => setField("tokenId", v)} />
          <LabeledInput label="Token secret" value={fields.tokenSecret ?? ""} onChange={(v) => setField("tokenSecret", v)} type="password" />
          <p className="text-faint">— or —</p>
          <LabeledInput label="Username (e.g. root@pam)" value={fields.username ?? ""} onChange={(v) => setField("username", v)} />
          <LabeledInput label="Password" value={fields.password ?? ""} onChange={(v) => setField("password", v)} type="password" />
          <label className="flex items-center gap-2 text-warn">
            <input type="checkbox" checked={allowSelfSigned} onChange={(e) => setAllowSelfSigned(e.target.checked)} />
            Allow self-signed certificate (development only — TLS verification is otherwise required)
          </label>
        </>
      )}

      {protocol === "SNMP_V3" && (
        <>
          <LabeledInput label="Username" value={fields.username ?? ""} onChange={(v) => setField("username", v)} />
          <LabeledInput label="Auth key" value={fields.authKey ?? ""} onChange={(v) => setField("authKey", v)} type="password" />
          <LabeledInput label="Priv key (optional)" value={fields.privKey ?? ""} onChange={(v) => setField("privKey", v)} type="password" />
        </>
      )}

      {error && <p className="text-danger">{error}</p>}
      <button
        type="submit"
        disabled={saving}
        className="w-full rounded-md bg-accent px-3 py-1.5 font-medium text-on-accent hover:bg-accent-hover disabled:opacity-50"
      >
        {saving ? "Saving…" : "Save credential"}
      </button>
    </form>
  );
}

function LabeledInput({
  label,
  value,
  onChange,
  placeholder,
  type = "text",
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  placeholder?: string;
  type?: string;
}) {
  return (
    <div>
      <label className="block text-2xs uppercase tracking-wide text-faint">{label}</label>
      <input
        type={type}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        className="mt-1 w-full rounded-md border border-line-strong bg-canvas px-2 py-1.5 text-fg outline-none focus:border-accent"
      />
    </div>
  );
}

function splitList(value: string): string[] {
  return value.split(",").map((s) => s.trim()).filter(Boolean);
}
