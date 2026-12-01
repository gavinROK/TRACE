import type { EnvironmentRole, OrganizationRole } from "@prisma/client";

/**
 * Everything that can be permitted in an environment, and which role
 * carries what. This file is the whole policy: it is code, it is
 * deterministic, and nothing else grants anything.
 *
 * Three roles, each a superset of the one before:
 *
 *  - VIEWER looks: the inventory, the topology, status and metrics.
 *    Nothing a viewer does causes TRACE to present a credential to a
 *    device, and a viewer does not read what was run or by whom.
 *  - OPERATOR works on what is already set up: runs commands and
 *    actions, checks health, scans, edits the inventory, reads the
 *    record, and decides on what an AI proposed — but only where the
 *    operator could have done the proposed thing directly.
 *  - ADMIN decides what is trusted: enrolls and removes credentials,
 *    accepts and resets host identities, manages routes and
 *    integrations, and says who else has access.
 *
 * Plans and subscriptions are deliberately absent. An entitlement says
 * whether a feature exists for an organization at all; it is checked
 * separately and can only ever take something away. Nothing a plan
 * says can add a permission to a role or a person.
 */
export const PERMISSIONS = [
  /** See the environment: devices, topology, status, metrics, routes. */
  "environment.read",
  /** Read the record: the audit log, command history and output, what is waiting for approval. */
  "audit.read",
  /** Look at the network: scan an authorized range, identify a host. */
  "discovery.run",
  /** Add, edit and remove devices in the inventory. */
  "device.manage",
  /** Cause TRACE to present a stored credential: health checks, diagnostics, verification. */
  "credential.use",
  /** Run commands and actions on devices. */
  "command.execute",
  /** Approve or reject what an AI or another program proposed. */
  "approval.decide",
  /** Decide which hosts are trusted: accept, confirm or reset an identity; manage access routes. */
  "route.manage",
  /** Enroll, assign and delete credentials. */
  "credential.manage",
  /** Connect and configure integrations (venya). */
  "integration.manage",
  /** Administer the environment itself, including who has access to it. */
  "environment.manage",
] as const;

export type Permission = (typeof PERMISSIONS)[number];

const VIEWER: readonly Permission[] = ["environment.read"];
const OPERATOR: readonly Permission[] = [...VIEWER, "audit.read", "discovery.run", "device.manage", "credential.use", "command.execute", "approval.decide"];
const ADMIN: readonly Permission[] = [...OPERATOR, "route.manage", "credential.manage", "integration.manage", "environment.manage"];

export const ROLE_PERMISSIONS: Readonly<Record<EnvironmentRole, ReadonlySet<Permission>>> = {
  VIEWER: new Set(VIEWER),
  OPERATOR: new Set(OPERATOR),
  ADMIN: new Set(ADMIN),
};

/** The least role that carries a permission — for telling someone what they would need. */
export function leastRoleFor(permission: Permission): EnvironmentRole {
  return (["VIEWER", "OPERATOR", "ADMIN"] as const).find((role) => ROLE_PERMISSIONS[role].has(permission)) ?? "ADMIN";
}

export const ROLE_LABEL: Readonly<Record<EnvironmentRole, string>> = { VIEWER: "Viewer", OPERATOR: "Operator", ADMIN: "Admin" };

/** Owners and admins of an organization administer every environment it has. A member has what each environment grants. */
export function impliedEnvironmentRole(role: OrganizationRole): EnvironmentRole | undefined {
  return role === "OWNER" || role === "ADMIN" ? "ADMIN" : undefined;
}

/**
 * What a program (an API client: an MCP server, the command line) may
 * be given. A program is never a person: it has no role, and the only
 * state-changing routes open to it are the ones marked `@AgentRoute`.
 *
 *  - read     see the environment
 *  - history  read the audit log and command history
 *  - probe    call the routes that only look (health checks, fixed diagnostics, a scan)
 *  - propose  call the routes that turn a request into something a person must approve
 */
export const CLIENT_CAPABILITIES = ["read", "history", "probe", "propose"] as const;
export type ClientCapability = (typeof CLIENT_CAPABILITIES)[number];

/** What a capability lets a program read. Reading is all a capability's permissions are used for:
 * what a program may change is decided by the route's `@AgentRoute` mark, not by a permission. */
export const CAPABILITY_READS: Readonly<Record<ClientCapability, readonly Permission[]>> = {
  read: ["environment.read"],
  history: ["audit.read"],
  probe: [],
  propose: [],
};

export function isClientCapability(value: unknown): value is ClientCapability {
  return typeof value === "string" && (CLIENT_CAPABILITIES as readonly string[]).includes(value);
}

/** How much standing in an organization a route asks for. */
export type OrganizationLevel = "member" | "admin" | "owner";

export function organizationRoleSatisfies(role: OrganizationRole, level: OrganizationLevel): boolean {
  if (level === "member") return true;
  if (level === "admin") return role === "OWNER" || role === "ADMIN";
  return role === "OWNER";
}
