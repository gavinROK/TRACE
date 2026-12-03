import type { InfraTopologyEdge } from "./infra-types";

/** What each kind of relationship is called on the map. Where it came from is said by how the line is drawn. */
export function describeLink(edge: Pick<InfraTopologyEdge, "type" | "kind">): string {
  const what = edge.type === "HOSTS" ? "hosts" : edge.type === "DEPENDS_ON" ? "depends on" : "connected to";
  return `${what}${edge.kind === "INFERRED" ? " (inferred)" : ""}`;
}

/** Where a relationship came from, in words — beside what the line's style already says. */
export const LINK_SOURCE: Record<InfraTopologyEdge["kind"], string> = {
  VERIFIED: "read from a device that knows",
  INFERRED: "concluded by TRACE, not confirmed",
  MANUAL: "drawn by a person",
};
