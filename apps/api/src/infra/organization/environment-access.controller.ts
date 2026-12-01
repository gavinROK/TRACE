import { Body, Controller, Delete, Get, HttpCode, Inject, Param, Put, Req, UseGuards } from "@nestjs/common";
import { InfraAuthenticatedRequest, TraceAccessGuard } from "../auth/trace-access.guard";
import { AuthorizationService } from "../authz/authorization.service";
import { ROLE_LABEL, ROLE_PERMISSIONS } from "../authz/permissions";
import { Requires } from "../authz/requires.decorator";
import { SetEnvironmentRoleDto } from "./dto/organization.dto";
import { OrganizationService } from "./organization.service";

/** Who has access to one environment, and what the caller's own access is. */
@UseGuards(TraceAccessGuard)
@Controller("infra/environments/:environmentId/access")
export class EnvironmentAccessController {
  constructor(
    @Inject(OrganizationService) private readonly organizations: OrganizationService,
    @Inject(AuthorizationService) private readonly authz: AuthorizationService,
  ) {}

  /** What the caller may do here — so an interface can leave out what would only be refused. The refusing is done by the server either way. */
  @Get("mine")
  async mine(@Req() req: InfraAuthenticatedRequest, @Param("environmentId") environmentId: string) {
    const access = await this.authz.access(req.principal, environmentId);
    return {
      role: access?.role ?? null,
      roleLabel: access?.role ? ROLE_LABEL[access.role] : null,
      permissions: [...(access?.permissions ?? [])],
      capabilities: access?.capabilities ? [...access.capabilities] : undefined,
      roles: (["VIEWER", "OPERATOR", "ADMIN"] as const).map((role) => ({ role, label: ROLE_LABEL[role], permissions: [...ROLE_PERMISSIONS[role]] })),
    };
  }

  @Requires("environment.manage")
  @Get()
  list(@Param("environmentId") environmentId: string) {
    return this.organizations.listEnvironmentAccess(environmentId);
  }

  @Requires("environment.manage")
  @Put(":userId")
  async set(@Req() req: InfraAuthenticatedRequest, @Param("environmentId") environmentId: string, @Param("userId") userId: string, @Body() dto: SetEnvironmentRoleDto) {
    await this.organizations.setEnvironmentRole(environmentId, req.actor, userId, dto.role);
    return { ok: true };
  }

  @Requires("environment.manage")
  @Delete(":userId")
  @HttpCode(204)
  async remove(@Req() req: InfraAuthenticatedRequest, @Param("environmentId") environmentId: string, @Param("userId") userId: string) {
    await this.organizations.removeEnvironmentRole(environmentId, req.actor, userId);
  }
}
