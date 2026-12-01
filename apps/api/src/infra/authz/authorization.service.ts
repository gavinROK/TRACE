import { ForbiddenException, Inject, Injectable, NotFoundException } from "@nestjs/common";
import type { EnvironmentRole, InfraApiClient, OrganizationRole } from "@prisma/client";
import { PrismaService } from "../../prisma/prisma.service";
import type { AgentRouteKind } from "../auth/agent-route.decorator";
import {
  CAPABILITY_READS,
  CLIENT_CAPABILITIES,
  PERMISSIONS,
  ROLE_LABEL,
  ROLE_PERMISSIONS,
  impliedEnvironmentRole,
  isClientCapability,
  leastRoleFor,
  organizationRoleSatisfies,
  type ClientCapability,
  type OrganizationLevel,
  type Permission,
} from "./permissions";
import { CLIENT_ACTOR_PREFIX, SHARED_TOKEN_ACTOR, SYSTEM_ACTOR_PREFIX, isProgram, userIdOf, type Principal } from "./principal";

export interface EnvironmentAccess {
  organizationId: string;
  /** A person's role here. Absent for a program. */
  role?: EnvironmentRole;
  /** What may be done here. For a program: only what it may read — what
   * it may change is decided by the route it calls, not by a permission. */
  permissions: ReadonlySet<Permission>;
  /** A program's capabilities. Absent for a person. */
  capabilities?: ReadonlySet<ClientCapability>;
}

const NOT_FOUND = "Environment not found";
const PROGRAM_ONLY_LOOKS = "This operation is not available to an AI or MCP client. It has to be done by a person signed in to TRACE.";

/**
 * The one place that answers "may this caller do this, here?".
 *
 * Every answer starts from the environment's organization: a person
 * who is not a member of it has no access, whatever else is on record;
 * a program reaches only the environments it was created for. From
 * there a person's role decides (permissions.ts), and a program's
 * capabilities do.
 *
 * Two different refusals, on purpose:
 *  - no access at all → "not found", exactly as if the environment did
 *    not exist. Someone outside an organization cannot learn what it has;
 *  - access, but not this → "forbidden", saying which role it takes.
 *
 * The HTTP guard calls this for every request. Services that act for a
 * caller without a request in hand — a tool the assistant runs, a
 * decision on a proposal — call it too, so the rule does not depend on
 * which door someone came through.
 */
@Injectable()
export class AuthorizationService {
  constructor(@Inject(PrismaService) private readonly prisma: PrismaService) {}

  /** Who an actor string names, when only the string travelled. Never guesses: an actor it cannot place is refused. */
  async principalOf(actor: string): Promise<Principal> {
    const userId = userIdOf(actor);
    if (userId) return { kind: "user", actor, userId };
    if (actor === SHARED_TOKEN_ACTOR) return { kind: "shared-token", actor };
    if (actor.startsWith(CLIENT_ACTOR_PREFIX)) {
      const client = await this.prisma.infraApiClient.findUnique({ where: { id: actor.slice(CLIENT_ACTOR_PREFIX.length) } });
      if (!client || !isUsable(client)) throw new ForbiddenException("This API client is no longer valid.");
      return clientPrincipal(client);
    }
    if (actor === "system" || actor.startsWith(SYSTEM_ACTOR_PREFIX)) return { kind: "system", actor };
    throw new ForbiddenException("This caller is not recognized.");
  }

  /** What the caller may do in an environment — or nothing at all, which is also the answer when it does not exist. */
  async access(who: Principal | string, environmentId: string): Promise<EnvironmentAccess | undefined> {
    const principal = typeof who === "string" ? await this.principalOf(who) : who;
    const environment = await this.prisma.infraEnvironment.findUnique({ where: { id: environmentId }, select: { organizationId: true } });
    if (!environment) return undefined;
    const organizationId = environment.organizationId;

    switch (principal.kind) {
      case "system":
        return { organizationId, role: "ADMIN", permissions: ROLE_PERMISSIONS.ADMIN };
      case "shared-token":
        return { organizationId, capabilities: new Set(CLIENT_CAPABILITIES), permissions: readsOf(CLIENT_CAPABILITIES) };
      case "client":
        if (principal.organizationId !== organizationId || !principal.environmentIds.includes(environmentId)) return undefined;
        return { organizationId, capabilities: principal.capabilities, permissions: readsOf([...principal.capabilities]) };
      case "user": {
        const [member, grant] = await Promise.all([
          this.prisma.organizationMember.findUnique({ where: { organizationId_userId: { organizationId, userId: principal.userId } }, select: { role: true } }),
          this.prisma.infraEnvironmentGrant.findUnique({ where: { environmentId_userId: { environmentId, userId: principal.userId } }, select: { role: true } }),
        ]);
        // Membership first. A grant left behind by someone who was removed gives nothing.
        if (!member) return undefined;
        const role = impliedEnvironmentRole(member.role) ?? grant?.role;
        return role ? { organizationId, role, permissions: ROLE_PERMISSIONS[role] } : undefined;
      }
    }
  }

  async can(who: Principal | string, permission: Permission, environmentId: string): Promise<boolean> {
    return (await this.access(who, environmentId))?.permissions.has(permission) ?? false;
  }

  /**
   * Refuses unless the caller may do this here. `route` is given by the
   * HTTP guard: for a program, a state-changing route is open only if it
   * carries an `@AgentRoute` mark and the program has that capability.
   */
  async assertEnvironment(who: Principal | string, environmentId: string, permission: Permission, route?: { safe: boolean; agentKind?: AgentRouteKind }): Promise<EnvironmentAccess> {
    const principal = typeof who === "string" ? await this.principalOf(who) : who;
    const access = await this.access(principal, environmentId);
    if (!access) throw new NotFoundException(NOT_FOUND);

    if (isProgram(principal)) {
      if (route && !route.safe) {
        if (!route.agentKind) throw new ForbiddenException(PROGRAM_ONLY_LOOKS);
        const needed: ClientCapability = route.agentKind === "probes" ? "probe" : "propose";
        if (!access.capabilities?.has(needed)) throw new ForbiddenException(`This API client was not given the "${needed}" capability.`);
        return access;
      }
      if (!access.permissions.has(permission)) {
        const capability = (CLIENT_CAPABILITIES as readonly ClientCapability[]).find((candidate) => CAPABILITY_READS[candidate].includes(permission));
        throw new ForbiddenException(capability ? `This API client was not given the "${capability}" capability.` : PROGRAM_ONLY_LOOKS);
      }
      return access;
    }

    if (!access.permissions.has(permission)) {
      throw new ForbiddenException(`This needs the ${ROLE_LABEL[leastRoleFor(permission)]} role in this environment${access.role ? ` — you have ${ROLE_LABEL[access.role]}` : ""}.`);
    }
    return access;
  }

  /** The environments the caller can see. `undefined` means every one (TRACE itself, and the shared token, as it always could). */
  async visibleEnvironmentIds(who: Principal | string): Promise<string[] | undefined> {
    const principal = typeof who === "string" ? await this.principalOf(who) : who;
    if (principal.kind === "system" || principal.kind === "shared-token") return undefined;
    if (principal.kind === "client") {
      const rows = await this.prisma.infraEnvironment.findMany({ where: { id: { in: [...principal.environmentIds] }, organizationId: principal.organizationId }, select: { id: true } });
      return rows.map((row) => row.id);
    }
    const memberships = await this.prisma.organizationMember.findMany({ where: { userId: principal.userId }, select: { organizationId: true, role: true } });
    if (memberships.length === 0) return [];
    const administered = memberships.filter((membership) => impliedEnvironmentRole(membership.role)).map((membership) => membership.organizationId);
    const memberOf = memberships.map((membership) => membership.organizationId);
    const rows = await this.prisma.infraEnvironment.findMany({
      where: { OR: [{ organizationId: { in: administered } }, { organizationId: { in: memberOf }, grants: { some: { userId: principal.userId } } }] },
      select: { id: true },
    });
    return rows.map((row) => row.id);
  }

  /** A person's standing in an organization. Programs have none. */
  async organizationRole(who: Principal | string, organizationId: string): Promise<OrganizationRole | undefined> {
    const principal = typeof who === "string" ? await this.principalOf(who) : who;
    if (principal.kind === "system") return "OWNER";
    if (principal.kind !== "user") return undefined;
    const member = await this.prisma.organizationMember.findUnique({ where: { organizationId_userId: { organizationId, userId: principal.userId } }, select: { role: true } });
    return member?.role;
  }

  async assertOrganization(who: Principal | string, organizationId: string, level: OrganizationLevel): Promise<OrganizationRole> {
    const principal = typeof who === "string" ? await this.principalOf(who) : who;
    if (isProgram(principal)) throw new ForbiddenException("Organization settings are for people signed in to TRACE, not for an AI or MCP client.");
    const role = await this.organizationRole(principal, organizationId);
    if (!role) throw new NotFoundException("Organization not found");
    if (!organizationRoleSatisfies(role, level)) throw new ForbiddenException(level === "owner" ? "Only an owner of this organization can do this." : "Only an owner or admin of this organization can do this.");
    return role;
  }

  /** For settings that belong to the installation: an owner or admin of an organization here. */
  async assertInstallationAdmin(who: Principal | string): Promise<void> {
    const principal = typeof who === "string" ? await this.principalOf(who) : who;
    if (principal.kind === "system") return;
    if (isProgram(principal)) throw new ForbiddenException("This setting is for people signed in to TRACE, not for an AI or MCP client.");
    const administers = await this.prisma.organizationMember.count({ where: { userId: principal.userId, role: { in: ["OWNER", "ADMIN"] } } });
    if (administers === 0) throw new ForbiddenException("Only an owner or admin can change this.");
  }

  /** The organizations a person belongs to, with their role in each. */
  async organizationsOf(userId: string): Promise<{ id: string; name: string; slug: string; role: OrganizationRole }[]> {
    const memberships = await this.prisma.organizationMember.findMany({ where: { userId }, orderBy: { createdAt: "asc" }, select: { role: true, organization: { select: { id: true, name: true, slug: true } } } });
    return memberships.map((membership) => ({ ...membership.organization, role: membership.role }));
  }
}

export function isUsable(client: Pick<InfraApiClient, "revokedAt" | "expiresAt">, now = new Date()): boolean {
  return !client.revokedAt && (!client.expiresAt || client.expiresAt > now);
}

export function clientPrincipal(client: Pick<InfraApiClient, "id" | "name" | "organizationId" | "environmentIds" | "capabilities">): Extract<Principal, { kind: "client" }> {
  return {
    kind: "client",
    actor: `${CLIENT_ACTOR_PREFIX}${client.id}`,
    clientId: client.id,
    name: client.name,
    organizationId: client.organizationId,
    environmentIds: client.environmentIds,
    // A capability nobody defined is not a capability.
    capabilities: new Set(client.capabilities.filter(isClientCapability)),
  };
}

function readsOf(capabilities: readonly ClientCapability[]): ReadonlySet<Permission> {
  return new Set(capabilities.flatMap((capability) => CAPABILITY_READS[capability]));
}

/** Every permission there is — for tests and for describing roles to a client. */
export const ALL_PERMISSIONS: readonly Permission[] = PERMISSIONS;
