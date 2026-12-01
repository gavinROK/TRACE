import { Body, Controller, Get, Inject, Param, Post, Req, UseGuards } from "@nestjs/common";
import { InfraAuthenticatedRequest, TraceAccessGuard } from "../auth/trace-access.guard";
import { RequiresOrganization } from "../authz/requires.decorator";
import { CreateMcpConnectionDto } from "./dto/mcp.dto";
import { McpConnectionsService } from "./mcp-connections.service";

/**
 * Connections belong to an organization and are made by the people who
 * administer it — the same people who decide who else may reach its
 * environments. A program, whatever token it holds, is never one of
 * them (TraceAccessGuard refuses it on every route here).
 *
 * Revoking a connection is revoking an API client:
 * DELETE infra/organizations/:organizationId/clients/:clientId.
 */
@UseGuards(TraceAccessGuard)
@Controller("infra/organizations/:organizationId/mcp-connections")
export class McpConnectionsController {
  constructor(@Inject(McpConnectionsService) private readonly connections: McpConnectionsService) {}

  @RequiresOrganization("admin")
  @Get()
  list(@Param("organizationId") organizationId: string) {
    return this.connections.list(organizationId);
  }

  /** Answers with a setup code, once. Nothing here ever answers with a token. */
  @RequiresOrganization("admin")
  @Post()
  create(@Req() req: InfraAuthenticatedRequest, @Param("organizationId") organizationId: string, @Body() dto: CreateMcpConnectionDto) {
    return this.connections.create(organizationId, req.actor, dto);
  }

  /** A new setup code for an existing connection: connect it again, or replace its token. */
  @RequiresOrganization("admin")
  @Post(":clientId/setup-code")
  reissue(@Req() req: InfraAuthenticatedRequest, @Param("organizationId") organizationId: string, @Param("clientId") clientId: string) {
    return this.connections.reissue(organizationId, req.actor, clientId);
  }
}
