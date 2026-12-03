import { Body, Controller, Delete, Get, HttpCode, Inject, Param, Patch, Post, Req, UseGuards } from "@nestjs/common";
import { InfraAuthenticatedRequest, TraceAccessGuard } from "../auth/trace-access.guard";
import { Requires } from "../authz/requires.decorator";
import { AddTopologyLinkDto, PlaceDevicesDto } from "./dto/topology.dto";
import { TopologyService } from "./topology.service";

/**
 * Reading the map is open to anyone who can see the environment,
 * programs included. Changing it — drawing or removing a connection,
 * moving a device — is editing the inventory, so it asks for
 * `device.manage`, and none of these routes carries `@AgentRoute`: a
 * program (an MCP client, the assistant) cannot call them at all. A
 * connection on the map that TRACE did not observe is always one a
 * person drew.
 */
@UseGuards(TraceAccessGuard)
@Controller("infra/environments/:environmentId/topology")
export class TopologyController {
  constructor(@Inject(TopologyService) private readonly topologyService: TopologyService) {}

  @Get()
  get(@Param("environmentId") environmentId: string) {
    return this.topologyService.getSnapshot(environmentId);
  }

  @Requires("device.manage")
  @Post("links")
  addLink(@Req() req: InfraAuthenticatedRequest, @Param("environmentId") environmentId: string, @Body() dto: AddTopologyLinkDto) {
    return this.topologyService.addLink(environmentId, req.actor, dto.fromDeviceId, dto.toDeviceId);
  }

  @Requires("device.manage")
  @Delete("links/:relationshipId")
  @HttpCode(204)
  removeLink(@Req() req: InfraAuthenticatedRequest, @Param("environmentId") environmentId: string, @Param("relationshipId") relationshipId: string) {
    return this.topologyService.removeLink(environmentId, req.actor, relationshipId);
  }

  @Requires("device.manage")
  @Patch("layout")
  place(@Req() req: InfraAuthenticatedRequest, @Param("environmentId") environmentId: string, @Body() dto: PlaceDevicesDto) {
    return this.topologyService.placeDevices(environmentId, req.actor, dto.positions);
  }

  @Requires("device.manage")
  @Delete("layout")
  @HttpCode(204)
  resetLayout(@Req() req: InfraAuthenticatedRequest, @Param("environmentId") environmentId: string) {
    return this.topologyService.resetLayout(environmentId, req.actor);
  }
}
