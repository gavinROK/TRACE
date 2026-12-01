import { Body, Controller, Get, Inject, Param, Post, Req, UseGuards } from "@nestjs/common";
import { AuditLogService } from "../audit/audit-log.service";
import { InfraAuthenticatedRequest, TraceAccessGuard } from "../auth/trace-access.guard";
import { AccessRoutesService } from "./access-routes.service";
import { AssignRouteCredentialDto, ConfirmHostIdentityDto, SetRouteTrustDto } from "./dto/route.dto";
import { Requires } from "../authz/requires.decorator";

/**
 * How a device is reached, for people to see and to decide. Reading is
 * open to any authenticated caller; every change here is a person's —
 * none of these routes is marked `@AgentRoute`, so the guard refuses
 * the MCP token on all of them.
 */
@UseGuards(TraceAccessGuard)
@Controller("infra/environments/:environmentId/devices/:deviceId/routes")
export class AccessRoutesController {
  constructor(
    @Inject(AccessRoutesService) private readonly routes: AccessRoutesService,
    @Inject(AuditLogService) private readonly auditLog: AuditLogService,
  ) {}

  @Get()
  list(@Param("environmentId") environmentId: string, @Param("deviceId") deviceId: string) {
    return this.routes.listForDevice(environmentId, deviceId);
  }

  @Requires("credential.manage")
  @Post(":routeId/credential")
  async assignCredential(
    @Req() req: InfraAuthenticatedRequest,
    @Param("environmentId") environmentId: string,
    @Param("deviceId") deviceId: string,
    @Param("routeId") routeId: string,
    @Body() dto: AssignRouteCredentialDto,
  ) {
    const route = await this.routes.assignCredential(environmentId, deviceId, routeId, dto.credentialId, req.actor);
    await this.record(req.actor, environmentId, deviceId, "route.credential.assign", { routeId, credentialId: dto.credentialId, endpoint: route.endpoint });
    return { ok: true };
  }

  @Requires("route.manage")
  @Post(":routeId/forget-host-identity")
  async forgetHostIdentity(
    @Req() req: InfraAuthenticatedRequest,
    @Param("environmentId") environmentId: string,
    @Param("deviceId") deviceId: string,
    @Param("routeId") routeId: string,
  ) {
    await this.routes.forgetHostIdentity(environmentId, deviceId, routeId);
    await this.record(req.actor, environmentId, deviceId, "route.host-identity.forget", { routeId });
    return { ok: true };
  }

  /** A person has been shown what answers on this route (see
   * `…/next-step/identity`) and accepts it. Until then nothing is
   * presented on the route. */
  @Requires("route.manage")
  @Post(":routeId/accept-identity")
  async acceptHostIdentity(
    @Req() req: InfraAuthenticatedRequest,
    @Param("environmentId") environmentId: string,
    @Param("deviceId") deviceId: string,
    @Param("routeId") routeId: string,
    @Body() dto: ConfirmHostIdentityDto,
  ) {
    await this.routes.acceptHostIdentity(environmentId, deviceId, routeId, dto.fingerprint, req.actor);
    await this.record(req.actor, environmentId, deviceId, "route.host-identity.accept", { routeId });
    return { ok: true };
  }

  @Requires("route.manage")
  @Post(":routeId/confirm-host-identity")
  async confirmHostIdentity(
    @Req() req: InfraAuthenticatedRequest,
    @Param("environmentId") environmentId: string,
    @Param("deviceId") deviceId: string,
    @Param("routeId") routeId: string,
    @Body() dto: ConfirmHostIdentityDto,
  ) {
    await this.routes.confirmHostIdentity(environmentId, deviceId, routeId, dto.fingerprint, req.actor);
    await this.record(req.actor, environmentId, deviceId, "route.host-identity.confirm", { routeId });
    return { ok: true };
  }

  /** How long the route stays trusted before a person must look again. */
  @Requires("route.manage")
  @Post(":routeId/trust")
  async setTrust(
    @Req() req: InfraAuthenticatedRequest,
    @Param("environmentId") environmentId: string,
    @Param("deviceId") deviceId: string,
    @Param("routeId") routeId: string,
    @Body() dto: SetRouteTrustDto,
  ) {
    const route = await this.routes.setTrustExpiry(environmentId, deviceId, routeId, dto.days);
    await this.record(req.actor, environmentId, deviceId, "route.trust.set", { routeId, days: dto.days, trustExpiresAt: route.trustExpiresAt });
    return { ok: true, trustExpiresAt: route.trustExpiresAt };
  }

  /** Stop presenting a credential on this route until a person assigns one again. */
  @Requires("route.manage")
  @Post(":routeId/revoke")
  async revoke(
    @Req() req: InfraAuthenticatedRequest,
    @Param("environmentId") environmentId: string,
    @Param("deviceId") deviceId: string,
    @Param("routeId") routeId: string,
  ) {
    await this.routes.revoke(environmentId, deviceId, routeId, req.actor);
    await this.record(req.actor, environmentId, deviceId, "route.revoke", { routeId });
    return { ok: true };
  }

  private record(actor: string, environmentId: string, deviceId: string, action: string, detail: Record<string, unknown>) {
    return this.auditLog.record({ environmentId, actor, action, targetType: "InfraDevice", targetId: deviceId, outcome: "success", detail });
  }
}
