"use client";

import { useMemo, useState } from "react";
import { InfraTopologyGraph } from "@/components/infra/InfraTopologyGraph";
import type { InfraTopologySnapshot } from "@/lib/infra-types";
import { KIND_LABEL } from "@/lib/device-kinds";
import { EmptyState, Input, PageHeader, Select } from "@/components/ui";

interface TopologyViewProps {
  snapshot: InfraTopologySnapshot;
  selectedId: string | null;
  onSelect: (id: string) => void;
}

export function TopologyView({ snapshot, selectedId, onSelect }: TopologyViewProps) {
  const [search, setSearch] = useState("");
  const [categoryFilter, setCategoryFilter] = useState<string>("ALL");

  const categories = useMemo(() => [...new Set(snapshot.nodes.map((n) => n.category))].sort(), [snapshot.nodes]);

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

  return (
    <div className="flex h-full flex-col">
      <PageHeader
        title="Topology"
        description={`${filtered.nodes.length} of ${snapshot.nodes.length} devices, grouped by network and by what they are · ${snapshot.edges.length === 0 ? "no connections recorded yet" : `${snapshot.edges.length} recorded ${snapshot.edges.length === 1 ? "connection" : "connections"}`}`}
        actions={
          <>
            <Input aria-label="Search devices" value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Name or address" className="w-48" />
            <Select aria-label="Kind" value={categoryFilter} onChange={(e) => setCategoryFilter(e.target.value)} className="w-48">
              <option value="ALL">All kinds</option>
              {categories.map((category) => (
                <option key={category} value={category}>{KIND_LABEL[category] ?? category}</option>
              ))}
            </Select>
          </>
        }
      />
      <div className="relative flex-1">
        {snapshot.nodes.length === 0 ? (
          <EmptyState className="h-full" title="Nothing to draw yet">The map fills in as devices are added and TRACE learns how they relate.</EmptyState>
        ) : (
          <InfraTopologyGraph snapshot={filtered} selectedId={selectedId} onSelect={onSelect} />
        )}
      </div>
    </div>
  );
}
