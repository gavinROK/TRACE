import { Body, Controller, Delete, Get, HttpCode, Inject, Param, Patch, Post, Query, Req, UseGuards } from "@nestjs/common";
import { AuditLogService } from "../audit/audit-log.service";
import { InfraAuthenticatedRequest, TraceAccessGuard } from "../auth/trace-access.guard";
import { AuthorizationService } from "../authz/authorization.service";
import { RequiresOrganization } from "../authz/requires.decorator";
import { ChangeMemberRoleDto, CreateApiClientDto, InviteMemberDto } from "./dto/organization.dto";
import { OrganizationService } from "./organization.service";
import { Counts } from "../plan/counts.decorator";

/**
 * An organization's own settings: who belongs to it and which programs
 * act for it. For people only — the guard refuses a program here
 * whatever it was given — and, apart from seeing the organization
 * itself, for its owners and admins.
 */
@UseGuards(TraceAccessGuard)
@Controller("infra/organizations")
export class OrganizationController {
  constructor(
    @Inject(OrganizationService) private readonly organizations: OrganizationService,
    @Inject(AuthorizationService) private readonly authz: AuthorizationService,
    @Inject(AuditLogService) private readonly auditLog: AuditLogService,
  ) {}

  /** The organizations the caller belongs to. A program belongs to none. */
  @Get()
  async mine(@Req() req: InfraAuthenticatedRequest) {
    return req.principal.kind === "user" ? this.authz.organizationsOf(req.principal.userId) : [];
  }

  @Get(":organizationId")
  async get(@Req() req: InfraAuthenticatedRequest, @Param("organizationId") organizationId: string) {
    return this.organizations.get(organizationId, await this.authz.assertOrganization(req.principal, organizationId, "member"));
  }

  @RequiresOrganization("admin")
  @Get(":organizationId/members")
  members(@Param("organizationId") organizationId: string) {
    return this.organizations.listMembers(organizationId);
  }

  @RequiresOrganization("admin")
  @Get(":organizationId/invites")
  invites(@Param("organizationId") organizationId: string) {
    return this.organizations.listInvites(organizationId);
  }

  @RequiresOrganization("admin")
  // Counted where a person asks for it, by someone already allowed to: accepting an invitation is not refused for a plan.
  @Counts("operators")
  @Post(":organizationId/invites")
  async invite(@Req() req: InfraAuthenticatedRequest, @Param("organizationId") organizationId: string, @Body() dto: InviteMemberDto) {
    const role = await this.authz.assertOrganization(req.principal, organizationId, "admin");
    return this.organizations.invite(organizationId, req.actor, role, dto);
  }

  @RequiresOrganization("admin")
  @Delete(":organizationId/invites/:inviteId")
  @HttpCode(204)
  async revokeInvite(@Req() req: InfraAuthenticatedRequest, @Param("organizationId") organizationId: string, @Param("inviteId") inviteId: string) {
    await this.organizations.revokeInvite(organizationId, req.actor, inviteId);
  }

  @RequiresOrganization("admin")
  @Patch(":organizationId/members/:userId")
  async changeRole(@Req() req: InfraAuthenticatedRequest, @Param("organizationId") organizationId: string, @Param("userId") userId: string, @Body() dto: ChangeMemberRoleDto) {
    const role = await this.authz.assertOrganization(req.principal, organizationId, "admin");
    await this.organizations.changeRole(organizationId, req.actor, role, userId, dto.role);
    return { ok: true };
  }

  @RequiresOrganization("admin")
  @Delete(":organizationId/members/:userId")
  @HttpCode(204)
  async removeMember(@Req() req: InfraAuthenticatedRequest, @Param("organizationId") organizationId: string, @Param("userId") userId: string) {
    const role = await this.authz.assertOrganization(req.principal, organizationId, "admin");
    await this.organizations.removeMember(organizationId, req.actor, role, userId);
  }

  @RequiresOrganization("admin")
  @Get(":organizationId/clients")
  clients(@Param("organizationId") organizationId: string) {
    return this.organizations.listClients(organizationId);
  }

  @RequiresOrganization("admin")
  @Post(":organizationId/clients")
  createClient(@Req() req: InfraAuthenticatedRequest, @Param("organizationId") organizationId: string, @Body() dto: CreateApiClientDto) {
    return this.organizations.createClient(organizationId, req.actor, dto);
  }

  @RequiresOrganization("admin")
  @Delete(":organizationId/clients/:clientId")
  @HttpCode(204)
  async revokeClient(@Req() req: InfraAuthenticatedRequest, @Param("organizationId") organizationId: string, @Param("clientId") clientId: string) {
    await this.organizations.revokeClient(organizationId, req.actor, clientId);
  }

  /** What happened to the organization itself: membership, roles, API clients. */
  @RequiresOrganization("admin")
  @Get(":organizationId/audit-log")
  auditTrail(@Param("organizationId") organizationId: string, @Query("limit") limit?: string) {
    return this.auditLog.listForOrganization(organizationId, limit ? Number(limit) : undefined);
  }
}
