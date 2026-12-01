import type { ClientCapability } from "./permissions";

/**
 * Who is asking. Exactly four kinds, and they are never confused:
 *
 *  - a person, signed in with a browser session;
 *  - a program with its own token (an API client), limited to the
 *    environments and capabilities it was created with;
 *  - the one shared token from TRACE's configuration
 *    (`TRACE_MCP_SERVICE_TOKEN`) — the original way an MCP server
 *    connected. It still works, reaches every environment as it always
 *    did, and identifies nobody in particular. Per-client tokens
 *    replace it;
 *  - TRACE itself (a background worker).
 *
 * Every audit entry records `actor`: "user:<id>", "client:<id>",
 * "claude-mcp" or "system:<what>".
 */
export type Principal =
  | { kind: "user"; actor: string; userId: string }
  | { kind: "client"; actor: string; clientId: string; name: string; organizationId: string; environmentIds: readonly string[]; capabilities: ReadonlySet<ClientCapability> }
  | { kind: "shared-token"; actor: string }
  | { kind: "system"; actor: string };

export const SHARED_TOKEN_ACTOR = "claude-mcp";
export const CLIENT_ACTOR_PREFIX = "client:";
export const USER_ACTOR_PREFIX = "user:";
export const SYSTEM_ACTOR_PREFIX = "system:";

/** A program, not a person: an API client or the shared token. */
export function isProgram(principal: Principal): principal is Extract<Principal, { kind: "client" | "shared-token" }> {
  return principal.kind === "client" || principal.kind === "shared-token";
}

/** The same question when all that is at hand is the actor string. */
export function isProgramActor(actor: string): boolean {
  return actor === SHARED_TOKEN_ACTOR || actor.startsWith(CLIENT_ACTOR_PREFIX);
}

export function userIdOf(actor: string): string | undefined {
  return actor.startsWith(USER_ACTOR_PREFIX) && actor.length > USER_ACTOR_PREFIX.length ? actor.slice(USER_ACTOR_PREFIX.length) : undefined;
}
