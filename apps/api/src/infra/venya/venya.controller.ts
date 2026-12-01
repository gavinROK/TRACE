import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  Inject,
  Param,
  Post,
  Req,
  UseGuards,
} from "@nestjs/common";
import { isMcpActor } from "../auth/mcp-actor";
import { InfraAuthenticatedRequest, TraceAccessGuard } from "../auth/trace-access.guard";
import { VenyaConnectDto } from "./dto/venya-connect.dto";
import { VenyaService, type VenyaConnectInput } from "./venya.service";
import { Requires } from "../authz/requires.decorator";

/**
 * Connecting, re-syncing, and disconnecting venya are human operator
 * actions: they store (or discard) a session a person authorized with a
 * hardware key, and bulk-create devices. An AI/MCP actor is refused
 * outright on those routes — it may only read status and secret
 * metadata. Running a command through venya is not here at all: that
 * goes through the console like any other device, behind the same
 * approval gate.
 *
 * venya-side failures are translated to HTTP by VenyaExceptionFilter
 * (registered app-wide by ConnectorsModule), so every route that can
 * reach a venya device reports them the same way.
 */
@UseGuards(TraceAccessGuard)
@Controller("infra/environments/:environmentId/venya")
export class VenyaController {
  constructor(@Inject(VenyaService) private readonly venya: VenyaService) {}

  @Get("status")
  status(@Param("environmentId") environmentId: string) {
    return this.venya.status(environmentId);
  }

  @Get("secrets")
  async secrets(@Param("environmentId") environmentId: string) {
    return { secrets: await this.venya.listSecrets(environmentId) };
  }

  @Requires("integration.manage")
  @Post("connect")
  connect(@Req() req: InfraAuthenticatedRequest, @Param("environmentId") environmentId: string, @Body() dto: VenyaConnectDto) {
    this.requireHuman(req.actor, "Connecting venya");
    // Validated before anything is attempted, so a malformed request is
    // rejected without venya (or the local CLI config) being touched.
    const input = toConnectInput(dto);
    return this.venya.connect(environmentId, req.actor, input);
  }

  @Requires("integration.manage")
  @Post("sync")
  sync(@Req() req: InfraAuthenticatedRequest, @Param("environmentId") environmentId: string) {
    this.requireHuman(req.actor, "Syncing venya executors into inventory");
    return this.venya.sync(environmentId, req.actor);
  }

  @Requires("integration.manage")
  @Delete("session")
  disconnect(@Req() req: InfraAuthenticatedRequest, @Param("environmentId") environmentId: string) {
    this.requireHuman(req.actor, "Disconnecting venya");
    return this.venya.disconnect(environmentId, req.actor);
  }

  private requireHuman(actor: string, what: string): void {
    if (isMcpActor(actor)) {
      throw new ForbiddenException(`${what} must be done by a human operator in TRACE, not an AI/MCP client.`);
    }
  }
}

function toConnectInput(dto: VenyaConnectDto): VenyaConnectInput {
  if (dto.useLocalCliSession) {
    return { source: "local-cli", caCertPath: dto.caCertPath };
  }
  if (!dto.serverUrl || !dto.accessToken) {
    throw new BadRequestException("Provide either useLocalCliSession: true, or both serverUrl and accessToken.");
  }
  return { source: "token", serverUrl: dto.serverUrl, accessToken: dto.accessToken, caCertPath: dto.caCertPath };
}
