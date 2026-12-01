"use client";

import { Plus, Radar, Search } from "lucide-react";
import { useMemo, useState } from "react";
import { infraApi, InfraApiError } from "@/lib/infra-api";
import type { InfraDeviceCategory, InfraDeviceSummary, InfraOnlineState } from "@/lib/infra-types";
import { CONFIDENCE, KIND_ICON, KIND_LABEL, KINDS, ONLINE, kindOf, timeAgo } from "@/lib/device-kinds";
import { Badge, Banner, Button, Dialog, EmptyState, Field, Input, PageHeader, Select, StatusDot, Table, Td, Th, Tooltip, Tr } from "@/components/ui";
import { useAccess } from "./access";

interface DevicesViewProps {
  environmentId: string;
  devices: InfraDeviceSummary[];
  selectedId: string | null;
  onSelect: (id: string) => void;
  onChanged: () => void;
  onOpenDiscovery: () => void;
}

const HOW: Record<string, string> = { SSH: "SSH", PROXMOX_API: "Proxmox API", SNMP_V3: "SNMP v3", VENDOR_API: "Vendor API", WINDOWS_WINRM: "WinRM", DOCKER_API: "Docker API", VENYA_AGENT: "venya" };

/** How TRACE reaches a device, in a word — or that it does not yet. */
function managedHow(device: InfraDeviceSummary): { label: string; managed: boolean } {
  const protocols = device.managementProtocols.filter((protocol) => protocol !== "NONE");
  if (device.enrollmentStatus === "ENROLLED" && protocols.length > 0) return { label: protocols.map((protocol) => HOW[protocol] ?? protocol).join(", "), managed: true };
  return { label: protocols.length > 0 ? "Not signed in yet" : "Not managed", managed: false };
}

/**
 * Everything in the environment, one row each. The columns answer, in
 * order: what is it called, what is it, where is it, is it up, can
 * TRACE act on it, and when did it last answer.
 */
export function DevicesView({ environmentId, devices, selectedId, onSelect, onChanged, onOpenDiscovery }: DevicesViewProps) {
  const { can } = useAccess();
  const [search, setSearch] = useState("");
  const [kind, setKind] = useState<InfraDeviceCategory | "ALL">("ALL");
  const [state, setState] = useState<InfraOnlineState | "ALL" | "UNMANAGED">("ALL");
  const [adding, setAdding] = useState(false);

  const kindsPresent = useMemo(() => KINDS.filter((candidate) => devices.some((device) => device.category === candidate)), [devices]);
  const filtered = useMemo(() => {
    const query = search.trim().toLowerCase();
    return devices
      .filter((device) => kind === "ALL" || device.category === kind)
      .filter((device) => state === "ALL" || (state === "UNMANAGED" ? !managedHow(device).managed : device.onlineState === state))
      .filter((device) => !query || [device.name, kindOf(device).label, device.manufacturer, device.model, device.operatingSystem, ...device.ipAddresses, ...device.tags].some((value) => value?.toLowerCase().includes(query)))
      .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
  }, [devices, search, kind, state]);

  return (
    <div className="flex h-full flex-col">
      <PageHeader
        title="Infrastructure"
        description={`${devices.length} device${devices.length === 1 ? "" : "s"}`}
        actions={
          <>
            {can("discovery.run") && <Button icon={<Radar className="size-4" aria-hidden />} onClick={onOpenDiscovery}>Discover</Button>}
            {can("device.manage") && <Button variant="primary" icon={<Plus className="size-4" aria-hidden />} onClick={() => setAdding(true)}>Add device</Button>}
          </>
        }
      />

      <div className="flex shrink-0 items-center gap-2 border-b border-line px-5 py-2">
        <div className="relative w-64 shrink-0">
          <Search className="pointer-events-none absolute top-2 left-2.5 size-3.5 text-faint" aria-hidden />
          <Input aria-label="Search devices" value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search name, kind, address, tag" className="pl-8" />
        </div>
        <div className="w-44 shrink-0">
          <Select aria-label="Kind" value={kind} onChange={(e) => setKind(e.target.value as InfraDeviceCategory | "ALL")}>
          <option value="ALL">All kinds</option>
          {kindsPresent.map((candidate) => (
            <option key={candidate} value={candidate}>{KIND_LABEL[candidate]}</option>
          ))}
          </Select>
        </div>
        <div className="w-36 shrink-0">
          <Select aria-label="State" value={state} onChange={(e) => setState(e.target.value as typeof state)}>
          <option value="ALL">Any state</option>
          <option value="ONLINE">Online</option>
          <option value="OFFLINE">Offline</option>
          <option value="UNKNOWN">Not checked</option>
          <option value="UNMANAGED">Not managed</option>
          </Select>
        </div>
        {filtered.length !== devices.length && <span className="ml-auto text-xs text-faint">{filtered.length} shown</span>}
      </div>

      <div className="min-h-0 flex-1 overflow-auto">
        {devices.length === 0 ? (
          <EmptyState
            title="No devices yet"
            action={can("discovery.run") ? <Button variant="primary" icon={<Radar className="size-4" aria-hidden />} onClick={onOpenDiscovery}>Discover devices</Button> : undefined}
          >
            Discover what is on a network you have authorized, or add a device by hand.
          </EmptyState>
        ) : filtered.length === 0 ? (
          <EmptyState title="Nothing matches">Try a different search, or clear the filters.</EmptyState>
        ) : (
          <Table label="Devices">
            <thead>
              <tr>
                <Th>Name</Th>
                <Th>What it is</Th>
                <Th>Address</Th>
                <Th>State</Th>
                <Th>Managed over</Th>
                <Th className="text-right">Last answered</Th>
              </tr>
            </thead>
            <tbody>
              {filtered.map((device) => {
                const Icon = KIND_ICON[device.category] ?? KIND_ICON.UNKNOWN;
                const what = kindOf(device);
                const how = managedHow(device);
                return (
                  <Tr key={device.id} onOpen={() => onSelect(device.id)} selected={selectedId === device.id} label={`Open ${device.name}`}>
                    <Td className="max-w-56 font-medium text-fg">
                      <span className="flex items-center gap-2">
                        <Icon className="size-3.5 shrink-0 text-faint" aria-hidden />
                        <span className="truncate">{device.name}</span>
                      </span>
                    </Td>
                    <Td className="max-w-64">
                      <span className="flex items-center gap-1.5">
                        <span className="truncate">{what.label}</span>
                        {what.setByPerson && (
                          <Tooltip content="Set by a person. Discovery does not change it.">
                            <span><Badge>Confirmed</Badge></span>
                          </Tooltip>
                        )}
                        {/* "Unknown device" already says it; a badge repeating it adds nothing. */}
                        {what.confidence && what.confidence !== "high" && what.confidence !== "unknown" && (
                          <Tooltip content={CONFIDENCE[what.confidence].says}>
                            <span><Badge tone={CONFIDENCE[what.confidence].tone}>{CONFIDENCE[what.confidence].label}</Badge></span>
                          </Tooltip>
                        )}
                      </span>
                    </Td>
                    <Td className="tabular font-mono text-2xs">{device.ipAddresses[0] ?? <span className="font-sans text-faint">None</span>}</Td>
                    <Td><StatusDot tone={ONLINE[device.onlineState].tone}>{ONLINE[device.onlineState].label}</StatusDot></Td>
                    <Td className={how.managed ? undefined : "text-faint"}>{how.label}</Td>
                    <Td className="tabular text-right text-faint">{timeAgo(device.lastContactAt)}</Td>
                  </Tr>
                );
              })}
            </tbody>
          </Table>
        )}
      </div>

      <AddDeviceDialog
        open={adding}
        environmentId={environmentId}
        onClose={() => setAdding(false)}
        onCreated={(id) => {
          setAdding(false);
          onChanged();
          onSelect(id);
        }}
      />
    </div>
  );
}

function AddDeviceDialog({ open, environmentId, onClose, onCreated }: { open: boolean; environmentId: string; onClose: () => void; onCreated: (id: string) => void }) {
  const [name, setName] = useState("");
  const [category, setCategory] = useState<InfraDeviceCategory>("SERVER");
  const [ip, setIp] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    setSaving(true);
    setError(null);
    try {
      const device = await infraApi.createDevice(environmentId, { name: name.trim(), category, ipAddresses: ip.trim() ? [ip.trim()] : [] });
      setName("");
      setIp("");
      onCreated(device.id);
    } catch (err) {
      setError(err instanceof InfraApiError ? err.message : "The device could not be added.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog open={open} onClose={onClose} title="Add a device" description="Adds a record to the inventory. Nothing is contacted until you ask TRACE to." size="sm">
      <form onSubmit={handleSubmit} className="space-y-3">
        <Field label="Name">{(control) => <Input {...control} required autoFocus value={name} onChange={(e) => setName(e.target.value)} placeholder="nas01" />}</Field>
        <Field label="What it is" hint="Your choice stands: discovery will not change it.">
          {(control) => (
            <Select {...control} value={category} onChange={(e) => setCategory(e.target.value as InfraDeviceCategory)}>
              {KINDS.map((candidate) => (
                <option key={candidate} value={candidate}>{KIND_LABEL[candidate]}</option>
              ))}
            </Select>
          )}
        </Field>
        <Field label="Address" optional hint="Where TRACE would reach it to manage it.">
          {(control) => <Input {...control} value={ip} onChange={(e) => setIp(e.target.value)} placeholder="192.168.1.20" inputMode="decimal" />}
        </Field>
        {error && <Banner tone="danger">{error}</Banner>}
        <div className="flex justify-end gap-2 pt-1">
          <Button onClick={onClose}>Cancel</Button>
          <Button type="submit" variant="primary" busy={saving} disabled={!name.trim()}>Add device</Button>
        </div>
      </form>
    </Dialog>
  );
}
