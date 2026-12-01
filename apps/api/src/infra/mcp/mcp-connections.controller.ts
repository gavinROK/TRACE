import { Body, Controller, Delete, Get, HttpCode, Inject, Param, Post, Req, UseGuards } from "@nestjs/common";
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
 * Deleting one here only removes what is no longer in use.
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

  /**
   * Removes a connection that is no longer in use (revoked, expired, never connected) from the list.
   * One that still works is refused with 409: revoke it first.
   */
  @RequiresOrganization("admin")
  @Delete(":clientId")
  @HttpCode(204)
  async remove(@Req() req: InfraAuthenticatedRequest, @Param("organizationId") organizationId: string, @Param("clientId") clientId: string): Promise<void> {
    await this.connections.remove(organizationId, req.actor, clientId);
  }
}
