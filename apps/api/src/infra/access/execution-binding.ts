import type { AccessBinding } from "./access-binding";

/**
 * What a proposed action is bound to, stored with the pending approval.
 * `digest` covers the exact operation (the command text, or the action
 * and its parameters): what runs after approval must hash to the same
 * value as what was proposed, against the same targets.
 */
export interface ExecutionBinding {
  version: 1;
  kind: "command" | "action";
  digest: string;
  timeoutMs?: number;
  targets: AccessBinding[];
}

/** The approval a tool call is running under. */
export interface ApprovalContext {
  pendingActionId: string;
  binding: unknown;
}

/** Tools whose approval leads to something being done on a device. An
 * approval for one of these cannot exist without a binding. */
export const BOUND_TOOLS = new Set(["execute_command", "execute_group_command", "perform_action"]);

export const MAX_GROUP_TARGETS = 64;

const DEFAULT_APPROVAL_TTL_MS = 15 * 60_000;
const MIN_APPROVAL_TTL_MS = 60_000;
const MAX_APPROVAL_TTL_MS = 24 * 60 * 60_000;

/** How long a proposed action can wait for a decision. A stale approval
 * is a decision about a situation that no longer exists. */
export function approvalTtlMs(): number {
  const configured = Number(process.env.TRACE_APPROVAL_TTL_MS);
  if (!Number.isFinite(configured) || configured <= 0) return DEFAULT_APPROVAL_TTL_MS;
  return Math.min(Math.max(Math.floor(configured), MIN_APPROVAL_TTL_MS), MAX_APPROVAL_TTL_MS);
}
