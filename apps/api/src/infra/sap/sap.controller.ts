import { Body, Controller, Get, Inject, Param, Post, Req, UseGuards } from "@nestjs/common";
import { TraceAccessGuard, type InfraAuthenticatedRequest } from "../auth/trace-access.guard";
import { AnswerPromptDto, ProtocolDto } from "./dto/sap.dto";
import { SapService } from "./sap.service";
import { Requires } from "../authz/requires.decorator";

/**
 * System Autonomous Prompting over HTTP.
 *
 * The two GET routes say where a device stands and what is needed —
 * field names and reasons, never a value — and are readable by an agent
 * like any other GET. Every POST is for a person: none carries
 * `@AgentRoute`, so the access guard refuses them for the MCP service
 * token before this controller runs. An agent can see that a credential
 * is needed; it cannot supply one, choose a protocol, or make TRACE
 * contact anything through here.
 */
@UseGuards(TraceAccessGuard)
@Controller("infra/environments/:environmentId")
export class SapController {
  constructor(@Inject(SapService) private readonly sap: SapService) {}

  @Get("pending")
  pending(@Param("environmentId") environmentId: string) {
    return this.sap.pending(environmentId);
  }

  @Get("devices/:deviceId/next-step")
  next(@Param("environmentId") environmentId: string, @Param("deviceId") deviceId: string) {
    return this.sap.next(environmentId, deviceId);
  }

  /** What TRACE knows about what a device is: the evidence, the conclusion, what a person confirmed. */
  @Get("devices/:deviceId/identity")
  identityView(@Param("environmentId") environmentId: string, @Param("deviceId") deviceId: string) {
    return this.sap.identityOf(environmentId, deviceId);
  }

  /** Look again — from outside, inside an authorized network — and, where TRACE can sign in, ask the device itself. */
  @Requires("discovery.run")
  @Post("devices/:deviceId/identity/refresh")
  refreshIdentity(@Req() req: InfraAuthenticatedRequest, @Param("environmentId") environmentId: string, @Param("deviceId") deviceId: string) {
    return this.sap.refreshIdentity(environmentId, deviceId, req.actor);
  }

  @Requires("discovery.run")
  @Post("devices/:deviceId/next-step/probe")
  probe(@Req() req: InfraAuthenticatedRequest, @Param("environmentId") environmentId: string, @Param("deviceId") deviceId: string) {
    return this.sap.probe(environmentId, deviceId, req.actor);
  }

  @Requires("device.manage")
  @Post("devices/:deviceId/next-step/protocol")
  protocol(@Req() req: InfraAuthenticatedRequest, @Param("environmentId") environmentId: string, @Param("deviceId") deviceId: string, @Body() dto: ProtocolDto) {
    return this.sap.chooseProtocol(environmentId, deviceId, req.actor, dto.protocol);
  }

  @Requires("route.manage")
  @Post("devices/:deviceId/next-step/identity")
  identity(@Param("environmentId") environmentId: string, @Param("deviceId") deviceId: string, @Body() dto: ProtocolDto) {
    return this.sap.presentedIdentity(environmentId, deviceId, dto.protocol);
  }

  @Requires("credential.manage")
  @Post("devices/:deviceId/next-step/answer")
  answer(@Req() req: InfraAuthenticatedRequest, @Param("environmentId") environmentId: string, @Param("deviceId") deviceId: string, @Body() dto: AnswerPromptDto) {
    return this.sap.answer(environmentId, deviceId, req.actor, dto);
  }

  @Requires("credential.use")
  @Post("devices/:deviceId/next-step/verify")
  verify(@Req() req: InfraAuthenticatedRequest, @Param("environmentId") environmentId: string, @Param("deviceId") deviceId: string) {
    return this.sap.verify(environmentId, deviceId, req.actor);
  }
}
