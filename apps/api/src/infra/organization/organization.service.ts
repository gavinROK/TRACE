import { BadRequestException, ConflictException, ForbiddenException, GoneException, Inject, Injectable, NotFoundException } from "@nestjs/common";
import { EnvironmentRole, OrganizationRole, Prisma } from "@prisma/client";
import { createHash, randomBytes } from "node:crypto";
import { PrismaService } from "../../prisma/prisma.service";
import { AuditLogService } from "../audit/audit-log.service";
import { CLIENT_TOKEN_PREFIX, hashClientToken } from "../auth/trace-access.guard";
import { TraceAuthService, normalizeEmail } from "../auth/trace-auth.service";
import { isUsable } from "../authz/authorization.service";
import { ROLE_PERMISSIONS, impliedEnvironmentRole, isClientCapability, type ClientCapability } from "../authz/permissions";
import { userIdOf } from "../authz/principal";
import type { CreateApiClientDto, EnvironmentGrantDto, InviteMemberDto } from "./dto/organization.dto";

const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const GENERIC_INVITE_ERROR = "This invitation is not valid. It may have been used, withdrawn, or have expired — ask for a new one.";

export interface MemberView {
  userId: string;
  email: string;
  role: OrganizationRole;
  since: Date;
  /** What they may do in each environment: implied for owners and admins, granted for members. */
  environments: { environmentId: string; name: string; role: EnvironmentRole; implied: boolean }[];
}

/**
 * Who belongs to an organization, what each person may do in each of
 * its environments, and which programs may act for it.
 *
 * The rules that keep an organization from locking itself out or being
 * taken over from inside are here, not in the interface:
 *  - there is always at least one owner;
 *  - only an owner makes, changes or removes an owner;
 *  - nobody changes their own role or removes themselves;
 *  - an invited person sets their own password — nobody sets one for
 *    them, and the invitation link works once;
 *  - a program's token is shown once and stored only as a hash.
 */
@Injectable()
export class OrganizationService {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(AuditLogService) private readonly auditLog: AuditLogService,
    @Inject(TraceAuthService) private readonly auth: TraceAuthService,
  ) {}

  // --- Organizations ---------------------------------------------------

  async get(organizationId: string, role: OrganizationRole) {
    const organization = await this.prisma.organization.findUnique({ where: { id: organizationId }, select: { id: true, name: true, slug: true, createdAt: true, _count: { select: { members: true, infraEnvironments: true } } } });
    if (!organization) throw new NotFoundException("Organization not found");
    return { id: organization.id, name: organization.name, slug: organization.slug, createdAt: organization.createdAt, role, members: organization._count.members, environments: organization._count.infraEnvironments };
  }

  // --- Members ---------------------------------------------------------

  async listMembers(organizationId: string): Promise<MemberView[]> {
    const [members, environments] = await Promise.all([
      this.prisma.organizationMember.findMany({ where: { organizationId }, orderBy: { createdAt: "asc" }, select: { userId: true, role: true, createdAt: true, user: { select: { email: true } } } }),
      this.prisma.infraEnvironment.findMany({ where: { organizationId }, orderBy: { name: "asc" }, select: { id: true, name: true, grants: { select: { userId: true, role: true } } } }),
    ]);
    return members.map((member) => {
      const implied = impliedEnvironmentRole(member.role);
      return {
        userId: member.userId,
        email: member.user.email,
        role: member.role,
        since: member.createdAt,
        environments: environments.flatMap((environment) => {
          const role = implied ?? environment.grants.find((grant) => grant.userId === member.userId)?.role;
          return role ? [{ environmentId: environment.id, name: environment.name, role, implied: Boolean(implied) }] : [];
        }),
      };
    });
  }

  /**
   * Adds a person. Someone who already has an account here is added at
   * once; anyone else gets an invitation link — returned exactly once,
   * to be handed to them — and chooses their own password when they
   * open it.
   */
  async invite(organizationId: string, actor: string, actorRole: OrganizationRole, dto: InviteMemberDto): Promise<{ added: true; userId: string } | { added: false; inviteId: string; token: string; expiresAt: Date }> {
    const email = normalizeEmail(dto.email);
    this.assertMayAssign(actorRole, dto.role);
    const grants = await this.validGrants(organizationId, dto.role, dto.grants ?? []);

    const existing = await this.prisma.traceUser.findUnique({ where: { email }, select: { id: true } });
    if (existing) {
      const already = await this.prisma.organizationMember.findUnique({ where: { organizationId_userId: { organizationId, userId: existing.id } }, select: { id: true } });
      if (already) throw new ConflictException(`${email} is already a member of this organization.`);
      await this.prisma.$transaction([
        this.prisma.organizationMember.create({ data: { organizationId, userId: existing.id, role: dto.role, addedBy: actor } }),
        ...grants.map((grant) => this.prisma.infraEnvironmentGrant.create({ data: { environmentId: grant.environmentId, userId: existing.id, role: grant.role, grantedBy: actor } })),
      ]);
      await this.auditLog.record({ organizationId, actor, action: "organization.member.add", targetType: "TraceUser", targetId: existing.id, outcome: "success", detail: { email, role: dto.role, environments: grants.length } });
      return { added: true, userId: existing.id };
    }

    const token = randomBytes(32).toString("base64url");
    const expiresAt = new Date(Date.now() + INVITE_TTL_MS);
    // One open invitation per address: a new one replaces the old link.
    await this.prisma.traceInvite.updateMany({ where: { organizationId, email, acceptedAt: null, revokedAt: null }, data: { revokedAt: new Date() } });
    const invite = await this.prisma.traceInvite.create({ data: { organizationId, email, role: dto.role, grants: grants as unknown as Prisma.InputJsonValue, tokenHash: hashInviteToken(token), expiresAt, createdBy: actor } });
    await this.auditLog.record({ organizationId, actor, action: "organization.invite.create", targetType: "TraceInvite", targetId: invite.id, outcome: "success", detail: { email, role: dto.role, environments: grants.length, expiresAt } });
    return { added: false, inviteId: invite.id, token, expiresAt };
  }

  async listInvites(organizationId: string) {
    const invites = await this.prisma.traceInvite.findMany({ where: { organizationId, acceptedAt: null, revokedAt: null, expiresAt: { gt: new Date() } }, orderBy: { createdAt: "desc" }, select: { id: true, email: true, role: true, expiresAt: true, createdAt: true, createdBy: true } });
    return invites;
  }

  async revokeInvite(organizationId: string, actor: string, inviteId: string): Promise<void> {
    const revoked = await this.prisma.traceInvite.updateMany({ where: { id: inviteId, organizationId, acceptedAt: null, revokedAt: null }, data: { revokedAt: new Date() } });
    if (revoked.count !== 1) throw new NotFoundException("Invitation not found");
    await this.auditLog.record({ organizationId, actor, action: "organization.invite.revoke", targetType: "TraceInvite", targetId: inviteId, outcome: "success" });
  }

  /** What an invitation link shows before it is accepted. Says nothing that tells a guessed token from a used one. */
  async describeInvite(token: string): Promise<{ email: string; organization: string; role: OrganizationRole }> {
    const invite = await this.prisma.traceInvite.findUnique({ where: { tokenHash: hashInviteToken(token) }, select: { email: true, role: true, acceptedAt: true, revokedAt: true, expiresAt: true, organization: { select: { name: true } } } });
    if (!invite || invite.acceptedAt || invite.revokedAt || invite.expiresAt <= new Date()) throw new GoneException(GENERIC_INVITE_ERROR);
    return { email: invite.email, organization: invite.organization.name, role: invite.role };
  }

  /** The invited person chooses a password; the account, the membership and the environment access are created together, once. */
  async acceptInvite(token: string, password: string): Promise<{ userId: string; email: string }> {
    const tokenHash = hashInviteToken(token);
    const invite = await this.prisma.traceInvite.findUnique({ where: { tokenHash } });
    if (!invite || invite.acceptedAt || invite.revokedAt || invite.expiresAt <= new Date()) throw new GoneException(GENERIC_INVITE_ERROR);

    const user = await this.prisma.$transaction(async (tx) => {
      // Claimed inside the transaction: a link opened twice at once creates one account, not two.
      const claimed = await tx.traceInvite.updateMany({ where: { id: invite.id, acceptedAt: null, revokedAt: null, expiresAt: { gt: new Date() } }, data: { acceptedAt: new Date() } });
      if (claimed.count !== 1) throw new GoneException(GENERIC_INVITE_ERROR);
      if (await tx.traceUser.findUnique({ where: { email: invite.email }, select: { id: true } })) {
        throw new ConflictException("An account with this address already exists. Sign in, and ask an owner or admin to add you.");
      }
      const account = await this.auth.createAccount(invite.email, password, tx);
      await tx.organizationMember.create({ data: { organizationId: invite.organizationId, userId: account.id, role: invite.role, addedBy: invite.createdBy } });
      // The access named when the invitation was made — checked again against what exists now.
      const grants = await this.validGrants(invite.organizationId, invite.role, asGrants(invite.grants), tx, false);
      for (const grant of grants) await tx.infraEnvironmentGrant.create({ data: { environmentId: grant.environmentId, userId: account.id, role: grant.role, grantedBy: invite.createdBy } });
      return account;
    });
    await this.auditLog.record({ organizationId: invite.organizationId, actor: `user:${user.id}`, action: "organization.invite.accept", targetType: "TraceInvite", targetId: invite.id, outcome: "success", detail: { email: invite.email, role: invite.role } });
    return { userId: user.id, email: user.email };
  }

  async changeRole(organizationId: string, actor: string, actorRole: OrganizationRole, userId: string, role: OrganizationRole): Promise<void> {
    if (userIdOf(actor) === userId) throw new BadRequestException("You cannot change your own role. Another owner or admin has to.");
    const member = await this.requireMember(organizationId, userId);
    this.assertMayAssign(actorRole, role);
    this.assertMayTouch(actorRole, member.role);
    if (member.role === role) return;
    await this.prisma.$transaction(async (tx) => {
      if (member.role === "OWNER") await this.assertAnotherOwner(tx, organizationId, userId);
      await tx.organizationMember.update({ where: { organizationId_userId: { organizationId, userId } }, data: { role } });
    });
    await this.auditLog.record({ organizationId, actor, action: "organization.member.role", targetType: "TraceUser", targetId: userId, outcome: "success", detail: { from: member.role, to: role } });
  }

  /** Removes a person: their membership, and with it every environment grant they had here. Effective on their next request. */
  async removeMember(organizationId: string, actor: string, actorRole: OrganizationRole, userId: string): Promise<void> {
    if (userIdOf(actor) === userId) throw new BadRequestException("You cannot remove yourself. Another owner or admin has to.");
    const member = await this.requireMember(organizationId, userId);
    this.assertMayTouch(actorRole, member.role);
    await this.prisma.$transaction(async (tx) => {
      if (member.role === "OWNER") await this.assertAnotherOwner(tx, organizationId, userId);
      await tx.infraEnvironmentGrant.deleteMany({ where: { userId, environment: { organizationId } } });
      await tx.organizationMember.delete({ where: { organizationId_userId: { organizationId, userId } } });
    });
    await this.auditLog.record({ organizationId, actor, action: "organization.member.remove", targetType: "TraceUser", targetId: userId, outcome: "success", detail: { role: member.role } });
  }

  // --- Access to one environment ---------------------------------------

  /** Everyone who can see this environment, and how: implied by their standing in the organization, or granted here. */
  async listEnvironmentAccess(environmentId: string) {
    const environment = await this.prisma.infraEnvironment.findUnique({ where: { id: environmentId }, select: { organizationId: true, grants: { select: { userId: true, role: true, grantedBy: true, createdAt: true } } } });
    if (!environment) throw new NotFoundException("Environment not found");
    const members = await this.prisma.organizationMember.findMany({ where: { organizationId: environment.organizationId }, orderBy: { createdAt: "asc" }, select: { userId: true, role: true, user: { select: { email: true } } } });
    return members.map((member) => {
      const implied = impliedEnvironmentRole(member.role);
      const grant = environment.grants.find((candidate) => candidate.userId === member.userId);
      const role = implied ?? grant?.role ?? null;
      return { userId: member.userId, email: member.user.email, organizationRole: member.role, role, implied: Boolean(implied), permissions: role ? [...ROLE_PERMISSIONS[role]] : [] };
    });
  }

  async setEnvironmentRole(environmentId: string, actor: string, userId: string, role: EnvironmentRole): Promise<void> {
    const environment = await this.prisma.infraEnvironment.findUnique({ where: { id: environmentId }, select: { organizationId: true } });
    if (!environment) throw new NotFoundException("Environment not found");
    const member = await this.requireMember(environment.organizationId, userId);
    if (impliedEnvironmentRole(member.role)) throw new BadRequestException("Owners and admins of the organization already administer every environment. Change their role in the organization instead.");
    await this.prisma.infraEnvironmentGrant.upsert({ where: { environmentId_userId: { environmentId, userId } }, create: { environmentId, userId, role, grantedBy: actor }, update: { role, grantedBy: actor } });
    await this.auditLog.record({ environmentId, organizationId: environment.organizationId, actor, action: "environment.access.grant", targetType: "TraceUser", targetId: userId, outcome: "success", detail: { role } });
  }

  async removeEnvironmentRole(environmentId: string, actor: string, userId: string): Promise<void> {
    const removed = await this.prisma.infraEnvironmentGrant.deleteMany({ where: { environmentId, userId } });
    if (removed.count === 0) throw new NotFoundException("This person has no access granted in this environment.");
    const environment = await this.prisma.infraEnvironment.findUnique({ where: { id: environmentId }, select: { organizationId: true } });
    await this.auditLog.record({ environmentId, organizationId: environment?.organizationId, actor, action: "environment.access.revoke", targetType: "TraceUser", targetId: userId, outcome: "success" });
  }

  // --- Programs (API clients) ------------------------------------------

  async listClients(organizationId: string) {
    const clients = await this.prisma.infraApiClient.findMany({ where: { organizationId }, orderBy: { createdAt: "desc" } });
    return clients.map((client) => ({
      id: client.id,
      name: client.name,
      // "mcp": a connection set up by a setup code (Settings → Integrations). "api": a token shown once.
      kind: client.kind,
      tokenPrefix: client.tokenPrefix,
      environmentIds: client.environmentIds,
      capabilities: client.capabilities.filter(isClientCapability),
      createdAt: client.createdAt,
      createdBy: client.createdBy,
      expiresAt: client.expiresAt,
      lastUsedAt: client.lastUsedAt,
      revokedAt: client.revokedAt,
      usable: isUsable(client),
    }));
  }

  /** Creates a program's identity. The token is in this result and nowhere else, ever again. */
  async createClient(organizationId: string, actor: string, dto: CreateApiClientDto) {
    const capabilities = [...new Set(dto.capabilities)].filter(isClientCapability) as ClientCapability[];
    if (capabilities.length === 0) throw new BadRequestException("Choose at least one capability.");
    const environmentIds = [...new Set(dto.environmentIds)];
    if (environmentIds.length === 0) throw new BadRequestException("Choose at least one environment.");
    const owned = await this.prisma.infraEnvironment.count({ where: { id: { in: environmentIds }, organizationId } });
    if (owned !== environmentIds.length) throw new BadRequestException("Every environment must belong to this organization.");

    const token = `${CLIENT_TOKEN_PREFIX}${randomBytes(32).toString("base64url")}`;
    const expiresAt = dto.expiresInDays ? new Date(Date.now() + dto.expiresInDays * 24 * 60 * 60 * 1000) : null;
    const client = await this.prisma.infraApiClient.create({
      data: { organizationId, name: dto.name.trim(), tokenHash: hashClientToken(token), tokenPrefix: token.slice(0, CLIENT_TOKEN_PREFIX.length + 6), environmentIds, capabilities, expiresAt, createdBy: actor },
    });
    await this.auditLog.record({ organizationId, actor, action: "organization.client.create", targetType: "InfraApiClient", targetId: client.id, outcome: "success", detail: { name: client.name, environments: environmentIds.length, capabilities, expiresAt } });
    return { id: client.id, name: client.name, tokenPrefix: client.tokenPrefix, environmentIds, capabilities, expiresAt, token };
  }

  async revokeClient(organizationId: string, actor: string, clientId: string): Promise<void> {
    const revoked = await this.prisma.infraApiClient.updateMany({ where: { id: clientId, organizationId, revokedAt: null }, data: { revokedAt: new Date() } });
    if (revoked.count !== 1) throw new NotFoundException("API client not found");
    await this.auditLog.record({ organizationId, actor, action: "organization.client.revoke", targetType: "InfraApiClient", targetId: clientId, outcome: "success" });
  }

  // ---------------------------------------------------------------------

  private async requireMember(organizationId: string, userId: string) {
    const member = await this.prisma.organizationMember.findUnique({ where: { organizationId_userId: { organizationId, userId } }, select: { role: true } });
    if (!member) throw new NotFoundException("That person is not a member of this organization.");
    return member;
  }

  /** Only an owner hands out ownership. */
  private assertMayAssign(actorRole: OrganizationRole, role: OrganizationRole): void {
    if (role === "OWNER" && actorRole !== "OWNER") throw new ForbiddenException("Only an owner can make someone an owner.");
  }

  /** Only an owner changes or removes an owner. */
  private assertMayTouch(actorRole: OrganizationRole, targetRole: OrganizationRole): void {
    if (targetRole === "OWNER" && actorRole !== "OWNER") throw new ForbiddenException("Only an owner can change or remove an owner.");
  }

  private async assertAnotherOwner(tx: Prisma.TransactionClient, organizationId: string, exceptUserId: string): Promise<void> {
    const others = await tx.organizationMember.count({ where: { organizationId, role: "OWNER", NOT: { userId: exceptUserId } } });
    if (others === 0) throw new BadRequestException("An organization always has an owner. Make someone else an owner first.");
  }

  /** Environment access is given only to a plain member, only in this organization's environments, once per environment. */
  private async validGrants(
    organizationId: string,
    role: OrganizationRole,
    grants: EnvironmentGrantDto[],
    tx: Pick<Prisma.TransactionClient, "infraEnvironment"> = this.prisma,
    /** When asked for now, a wrong environment is an error. When honouring an older invitation, an environment that has since gone is simply left out. */
    strict = true,
  ): Promise<{ environmentId: string; role: EnvironmentRole }[]> {
    if (impliedEnvironmentRole(role)) return []; // owners and admins administer everything already
    const unique = new Map(grants.map((grant) => [grant.environmentId, grant.role]));
    if (unique.size === 0) return [];
    const owned = new Set((await tx.infraEnvironment.findMany({ where: { id: { in: [...unique.keys()] }, organizationId }, select: { id: true } })).map((environment) => environment.id));
    if (strict && owned.size !== unique.size) throw new BadRequestException("Every environment must belong to this organization.");
    return [...unique.entries()].filter(([environmentId]) => owned.has(environmentId)).map(([environmentId, grantedRole]) => ({ environmentId, role: grantedRole }));
  }
}

export function hashInviteToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

function asGrants(value: unknown): EnvironmentGrantDto[] {
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is EnvironmentGrantDto => Boolean(entry) && typeof entry === "object" && typeof (entry as EnvironmentGrantDto).environmentId === "string" && ["VIEWER", "OPERATOR", "ADMIN"].includes((entry as EnvironmentGrantDto).role));
}
