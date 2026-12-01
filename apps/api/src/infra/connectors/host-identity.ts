import { InfraAccessProvider, InfraManagementProtocol } from "@prisma/client";

/**
 * Which far ends can prove who they are before anything is presented
 * to them — and therefore must have done so, to a person, before TRACE
 * presents a credential.
 *
 * The rule (ADR 0011): where a host can show an identity first, a
 * credential goes only to an identity a person has looked at and
 * accepted. There is no automatic trust on first contact: an SSH client
 * at a terminal asks "are you sure you want to continue connecting?",
 * and TRACE does not answer that question on anyone's behalf.
 *
 * Only direct SSH qualifies today. A provider-held route (venya) is
 * authenticated by the provider; HTTPS routes do not yet pin a
 * certificate (tracked as debt), and are not weakened by this rule —
 * it adds a requirement where one can be met, it removes none.
 */
export type HostIdentityKind = "ssh-host-key" | "none";

export function hostIdentityKindOf(protocol: InfraManagementProtocol): HostIdentityKind {
  return protocol === InfraManagementProtocol.SSH ? "ssh-host-key" : "none";
}

/** True when nothing may be presented on this route until a person has
 * accepted the identity of what answers on it. */
export function requiresAcceptedIdentity(route: { protocol: InfraManagementProtocol; provider: InfraAccessProvider }): boolean {
  return route.provider === InfraAccessProvider.DIRECT && hostIdentityKindOf(route.protocol) !== "none";
}

/** A host key as TRACE records it: the public key blob, base64. */
export function looksLikeHostKey(value: string): boolean {
  return /^[A-Za-z0-9+/]{16,4096}={0,2}$/.test(value);
}
