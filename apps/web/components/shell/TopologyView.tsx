"use client";

import { useMemo, useState } from "react";
import { Link2, Wand2, X } from "lucide-react";
import { InfraTopologyGraph } from "@/components/infra/InfraTopologyGraph";
import { infraApi } from "@/lib/infra-api";
import { describeLink, LINK_SOURCE } from "@/lib/infra-links";
import type { InfraTopologyEdge, InfraTopologySnapshot, MapPosition } from "@/lib/infra-types";
import { KIND_LABEL } from "@/lib/device-kinds";
import { Banner, Button, Dialog, EmptyState, Field, IconButton, Input, PageHeader, Select } from "@/components/ui";
import { useAccess } from "./access";

interface TopologyViewProps {
  environmentId: string;
  snapshot: InfraTopologySnapshot;
  selectedId: string | null;
  onSelect: (id: string) => void;
  /** Something on the map changed on the server: read it again. */
  onChanged: () => void | Promise<unknown>;
}

/**
 * The map, and what a person may do to it: move devices, say what hangs
 * off what, and take back what was said. Everything the map shows that
 * TRACE did not observe is something a person drew, and says so.
 */
export function TopologyView({ environmentId, snapshot, selectedId, onSelect, onChanged }: TopologyViewProps) {
  const { can } = useAccess();
  const canEdit = can("device.manage");
  const [search, setSearch] = useState("");
  const [categoryFilter, setCategoryFilter] = useState<string>("ALL");
  const [selectedLinkId, setSelectedLinkId] = useState<string | null>(null);
  const [connecting, setConnecting] = useState(false);
  const [tidying, setTidying] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** Places just chosen here, shown at once — good until the server's own answer (a new snapshot) arrives. */
  const [chosen, setChosen] = useState<{ over: InfraTopologySnapshot["layout"]; positions: Record<string, MapPosition> } | null>(null);
  const placed = useMemo(() => (chosen && chosen.over === snapshot.layout ? chosen.positions : (snapshot.layout?.positions ?? {})), [chosen, snapshot.layout]);

  const categories = useMemo(() => [...new Set(snapshot.nodes.map((n) => n.category))].sort(), [snapshot.nodes]);
  const nameOf = useMemo(() => new Map(snapshot.nodes.map((node) => [node.id, node.name])), [snapshot.nodes]);

  const filtered = useMemo(() => {
    const query = search.trim().toLowerCase();
    const nodes = snapshot.nodes.filter(
      (n) =>
        (!query || n.name.toLowerCase().includes(query) || (n.address ?? "").includes(query)) &&
        (categoryFilter === "ALL" || n.category === categoryFilter),
    );
    const visibleIds = new Set(nodes.map((n) => n.id));
    const edges = snapshot.edges.filter((e) => visibleIds.has(e.from) && visibleIds.has(e.to));
    return { ...snapshot, nodes, edges };
  }, [snapshot, search, categoryFilter]);

  const drawn = snapshot.edges.filter((edge) => edge.kind === "MANUAL");
  const selectedLink = snapshot.edges.find((edge) => edge.id === selectedLinkId) ?? null;
  const said = (failure: unknown, fallback: string) => (failure instanceof Error && failure.message ? failure.message : fallback);

  async function place(positions: Record<string, MapPosition>) {
    setError(null);
    setChosen({ over: snapshot.layout, positions: { ...placed, ...positions } });
    try {
      const kept = await infraApi.placeDevices(environmentId, positions);
      setChosen({ over: snapshot.layout, positions: kept.positions });
    } catch (failure) {
      // What was not kept is not shown as if it were.
      setChosen(null);
      setError(said(failure, "The device could not be moved."));
      await onChanged();
    }
  }

  async function link(fromDeviceId: string, toDeviceId: string): Promise<boolean> {
    setError(null);
    setBusy(true);
    try {
      await infraApi.addTopologyLink(environmentId, fromDeviceId, toDeviceId);
      await onChanged();
      return true;
    } catch (failure) {
      setError(said(failure, "The connection could not be drawn."));
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function unlink(linkId: string) {
    setError(null);
    setBusy(true);
    try {
      await infraApi.removeTopologyLink(environmentId, linkId);
      setSelectedLinkId(null);
      await onChanged();
    } catch (failure) {
      setError(said(failure, "The connection could not be removed."));
    } finally {
      setBusy(false);
    }
  }

  async function tidy() {
    setError(null);
    setBusy(true);
    try {
      await infraApi.resetTopologyLayout(environmentId);
      setChosen({ over: snapshot.layout, positions: {} });
      setTidying(false);
      await onChanged();
    } catch (failure) {
      setError(said(failure, "The layout could not be reset."));
    } finally {
      setBusy(false);
    }
  }

  const connections = snapshot.edges.length === 0 ? "no connections recorded yet" : `${snapshot.edges.length} ${snapshot.edges.length === 1 ? "connection" : "connections"}${drawn.length > 0 ? ` (${drawn.length} drawn by hand)` : ""}`;

  return (
    <div className="flex h-full flex-col">
      <PageHeader
        title="Topology"
        description={`${filtered.nodes.length} of ${snapshot.nodes.length} devices · ${connections}`}
        actions={
          <>
            {canEdit && snapshot.nodes.length > 1 && (
              <Button size="sm" icon={<Link2 className="size-3.5" aria-hidden />} onClick={() => setConnecting(true)}>
                Connect devices
              </Button>
            )}
            {canEdit && Object.keys(placed).length > 0 && (
              <Button size="sm" variant="ghost" icon={<Wand2 className="size-3.5" aria-hidden />} onClick={() => setTidying(true)}>
                Tidy up
              </Button>
            )}
            <Input aria-label="Search devices" value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Name or address" className="w-44" />
            <Select aria-label="Kind" value={categoryFilter} onChange={(e) => setCategoryFilter(e.target.value)} className="w-40">
              <option value="ALL">All kinds</option>
              {categories.map((category) => (
                <option key={category} value={category}>{KIND_LABEL[category] ?? category}</option>
              ))}
            </Select>
          </>
        }
      />

      {error && (
        <Banner tone="danger" className="mx-5 mt-3" action={<IconButton label="Dismiss" size="sm" onClick={() => setError(null)}><X className="size-3.5" aria-hidden /></IconButton>}>
          {error}
        </Banner>
      )}

      {selectedLink ? (
        <div className="flex items-center gap-3 border-b border-line bg-panel/60 px-5 py-2 text-xs" role="region" aria-label="Selected connection">
          <span className="min-w-0 truncate text-fg">
            <span className="font-medium">{nameOf.get(selectedLink.from) ?? "A device"}</span>
            <span className="text-muted"> {describeLink(selectedLink)} </span>
            <span className="font-medium">{nameOf.get(selectedLink.to) ?? "a device"}</span>
          </span>
          <span className="shrink-0 text-faint">· {LINK_SOURCE[selectedLink.kind]}</span>
          <span className="ml-auto flex shrink-0 items-center gap-2">
            {selectedLink.kind === "MANUAL" && canEdit ? (
              <Button size="sm" variant="secondary" busy={busy} onClick={() => void unlink(selectedLink.id)}>
                Remove connection
              </Button>
            ) : selectedLink.kind !== "MANUAL" ? (
              <span className="text-faint">TRACE keeps this one: it goes when what it was read from stops reporting it.</span>
            ) : null}
            <IconButton label="Close" size="sm" onClick={() => setSelectedLinkId(null)}><X className="size-3.5" aria-hidden /></IconButton>
          </span>
        </div>
      ) : canEdit && snapshot.nodes.length > 1 && drawn.length === 0 ? (
        <p className="border-b border-line px-5 py-2 text-xs text-faint">
          To build the tree, say what hangs off what: drag the dot on a device&apos;s right edge onto the device that is plugged into it, or use <span className="text-muted">Connect devices</span>. Drag a device to move it.
        </p>
      ) : null}

      <div className="relative min-h-0 flex-1">
        {snapshot.nodes.length === 0 ? (
          <EmptyState className="h-full" title="Nothing to draw yet">The map fills in as devices are added and TRACE learns how they relate.</EmptyState>
        ) : (
          <InfraTopologyGraph
            snapshot={filtered}
            selectedId={selectedId}
            onSelect={onSelect}
            canEdit={canEdit}
            placed={placed}
            onPlace={(positions) => void place(positions)}
            onLink={(from, to) => void link(from, to)}
            selectedLinkId={selectedLinkId}
            onSelectLink={setSelectedLinkId}
          />
        )}
      </div>

      {connecting && <ConnectDialog snapshot={snapshot} drawn={drawn} busy={busy} onClose={() => setConnecting(false)} onLink={link} onUnlink={unlink} />}

      <Dialog
        open={tidying}
        onClose={() => setTidying(false)}
        title="Tidy up the map?"
        description="Every device goes back to where TRACE would put it. The places people chose are forgotten. Connections stay as they are."
        size="sm"
        footer={
          <>
            <Button variant="ghost" onClick={() => setTidying(false)}>Cancel</Button>
            <Button variant="primary" busy={busy} onClick={() => void tidy()}>Tidy up</Button>
          </>
        }
      >
        <p className="text-xs text-muted">
          {Object.keys(placed).length} {Object.keys(placed).length === 1 ? "device was" : "devices were"} placed by hand.
        </p>
      </Dialog>
    </div>
  );
}

interface ConnectDialogProps {
  snapshot: InfraTopologySnapshot;
  drawn: InfraTopologyEdge[];
  busy: boolean;
  onClose: () => void;
  onLink: (fromDeviceId: string, toDeviceId: string) => Promise<boolean>;
  onUnlink: (linkId: string) => Promise<void>;
}

/**
 * Saying what hangs off what without dragging anything: the same thing
 * the dot on a card does, for a keyboard, a small screen or a crowded
 * map. It also lists what has been drawn by hand, so it can be taken
 * back from here.
 */
function ConnectDialog({ snapshot, drawn, busy, onClose, onLink, onUnlink }: ConnectDialogProps) {
  const devices = useMemo(() => [...snapshot.nodes].sort((a, b) => a.name.localeCompare(b.name)), [snapshot.nodes]);
  const nameOf = useMemo(() => new Map(snapshot.nodes.map((node) => [node.id, node.name])), [snapshot.nodes]);
  const [device, setDevice] = useState("");
  const [upstream, setUpstream] = useState("");
  const ready = device !== "" && upstream !== "" && device !== upstream;

  return (
    <Dialog
      open
      onClose={onClose}
      title="Connect devices"
      description="Say what a device is plugged into. TRACE records it as drawn by you — it does not check it, and never draws one itself."
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>Done</Button>
          <Button
            variant="primary"
            busy={busy}
            disabled={!ready}
            onClick={async () => {
              if (await onLink(upstream, device)) {
                setDevice("");
                setUpstream("");
              }
            }}
          >
            Connect
          </Button>
        </>
      }
    >
      <div className="grid grid-cols-2 gap-3">
        <Field label="This device">
          {(field) => (
            <Select {...field} value={device} onChange={(event) => setDevice(event.target.value)}>
              <option value="">Choose…</option>
              {devices.map((candidate) => (
                <option key={candidate.id} value={candidate.id}>{candidate.name}</option>
              ))}
            </Select>
          )}
        </Field>
        <Field label="is plugged into" hint="The switch, router or host it reaches the network through.">
          {(field) => (
            <Select {...field} value={upstream} onChange={(event) => setUpstream(event.target.value)}>
              <option value="">Choose…</option>
              {devices
                .filter((candidate) => candidate.id !== device)
                .map((candidate) => (
                  <option key={candidate.id} value={candidate.id}>{candidate.name}</option>
                ))}
            </Select>
          )}
        </Field>
      </div>

      <h3 className="mt-5 mb-1.5 text-xs font-medium text-muted">Drawn by hand</h3>
      {drawn.length === 0 ? (
        <p className="text-xs text-faint">Nothing yet.</p>
      ) : (
        <ul className="divide-y divide-line rounded-md border border-line" aria-label="Connections drawn by hand">
          {drawn.map((edge) => (
            <li key={edge.id} className="flex items-center gap-2 px-3 py-1.5 text-xs">
              <span className="min-w-0 flex-1 truncate">
                <span className="text-fg">{nameOf.get(edge.to) ?? "A device"}</span>
                <span className="text-faint"> is plugged into </span>
                <span className="text-fg">{nameOf.get(edge.from) ?? "a device"}</span>
              </span>
              <Button size="sm" variant="ghost" disabled={busy} onClick={() => void onUnlink(edge.id)} aria-label={`Remove the connection between ${nameOf.get(edge.from) ?? "a device"} and ${nameOf.get(edge.to) ?? "a device"}`}>
                Remove
              </Button>
            </li>
          ))}
        </ul>
      )}
    </Dialog>
  );
}
