import { SHARED_TOKEN_ACTOR, isProgramActor } from "../authz/principal";

/**
 * The actor recorded for a request that carried the one shared token
 * from TRACE's configuration (`TRACE_MCP_SERVICE_TOKEN`). A program
 * with its own token is recorded as "client:<id>" instead, so the
 * record says which program it was.
 */
export const MCP_ACTOR = SHARED_TOKEN_ACTOR;

/**
 * True for any caller that is a program rather than a person — the
 * shared token or an API client. Every place that must tell "an AI or
 * MCP client" from "a person signed in" asks this one question: such a
 * caller may propose, never decide; may look, never enroll.
 */
export function isMcpActor(actor: string): boolean {
  return isProgramActor(actor);
}
