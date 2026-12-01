import { SetMetadata } from "@nestjs/common";

export const AGENT_ROUTE = "trace:agent-route";

/**
 * - "proposes": the handler turns an AI/MCP request into a pending
 *   approval instead of acting on it. It MUST check `isMcpActor` itself.
 * - "probes": the handler only looks (a health check, a fixed read-only
 *   diagnostic, a subnet scan) — the same thing the agent's read-only
 *   tools already do.
 */
export type AgentRouteKind = "proposes" | "probes";

/**
 * Marks the few state-changing routes an AI/MCP client may call.
 *
 * The MCP service token is denied every non-GET route that does not
 * carry this mark (`TraceAccessGuard`). So an agent's write surface is
 * this list and nothing else — a new controller method is closed to
 * agents until someone decides otherwise, here, in review.
 */
export const AgentRoute = (kind: AgentRouteKind) => SetMetadata(AGENT_ROUTE, kind);
