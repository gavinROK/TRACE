import { AiActionClassification } from "@prisma/client";

/**
 * Fields that decide where TRACE sends commands and credentials for a
 * device: its address, and the protocols and port used to reach it. An
 * agent-proposed edit to any of them is presented to the approver as
 * destructive — after it, the same device name means a different
 * machine.
 *
 * A device's notes are not among them any more. Which guest an action
 * on a hypervisor lands on comes from `providerRef`, which only the
 * hypervisor's own discovery writes and no edit — a person's or an
 * agent's — can set.
 */
export const ROUTING_FIELDS = ["ipAddresses", "managementProtocols", "managementPort"] as const;

export function classifyDeviceUpdate(patch: Record<string, unknown>): AiActionClassification {
  return ROUTING_FIELDS.some((field) => patch[field] !== undefined)
    ? AiActionClassification.DESTRUCTIVE
    : AiActionClassification.ADMINISTRATIVE;
}
