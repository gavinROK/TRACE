import { BadRequestException, Body, Controller, ForbiddenException, Get, Inject, Param, Post, Query, Req, UseGuards } from "@nestjs/common";
import { AiActionClassification } from "@prisma/client";
import { AgentRoute } from "../auth/agent-route.decorator";
import { InfraAuthenticatedRequest, TraceAccessGuard } from "../auth/trace-access.guard";
import { ProposalsService } from "../proposals/proposals.service";
import { isMcpActor } from "../auth/mcp-actor";
import { CommandExecutionService } from "./command-execution.service";
import { ExecCommandDto, ExecGroupCommandDto } from "./dto/exec-command.dto";
import { Requires } from "../authz/requires.decorator";

@UseGuards(TraceAccessGuard)
@Controller("infra/environments/:environmentId/console")
export class ConsoleController {
  constructor(
    @Inject(CommandExecutionService) private readonly commandExecution: CommandExecutionService,
    @Inject(ProposalsService) private readonly proposals: ProposalsService,
  ) {}

  /**
   * Running an arbitrary shell command is always ADMINISTRATIVE when
   * proposed by an external MCP client (TRACE v0.4) — never executed
   * directly, regardless of how the client's own UI chose to present
   * it to its user, since TRACE cannot verify that presentation
   * happened. A real browser session (a human already looking at
   * TRACE's own UI, authenticated to it directly) is unaffected: this
   * only checks `req.actor`, which TraceAccessGuard sets to
   * "claude-mcp" for exactly one thing — a request bearing
   * TRACE_MCP_SERVICE_TOKEN — and never for a session cookie.
   */
  @Requires("command.execute")
  @AgentRoute("proposes")
  @Post("exec")
  async exec(@Req() req: InfraAuthenticatedRequest, @Param("environmentId") environmentId: string, @Body() dto: ExecCommandDto) {
    if (isMcpActor(req.actor)) {
      return this.proposeForApproval(environmentId, "execute_command", { deviceName: dto.deviceName, command: dto.command, timeoutMs: dto.timeoutMs }, AiActionClassification.ADMINISTRATIVE, req.actor);
    }
    return this.commandExecution.executeOnDevice(environmentId, req.actor, dto.deviceName, dto.command, dto.timeoutMs);
  }

  @Requires("command.execute")
  @AgentRoute("proposes")
  @Post("exec-group")
  async execGroup(@Req() req: InfraAuthenticatedRequest, @Param("environmentId") environmentId: string, @Body() dto: ExecGroupCommandDto) {
    if (isMcpActor(req.actor)) {
      return this.proposeForApproval(
        environmentId,
        "execute_group_command",
        { deviceNames: dto.deviceNames, command: dto.command, timeoutMs: dto.timeoutMs },
        AiActionClassification.ADMINISTRATIVE,
        req.actor,
      );
    }
    if (dto.deviceNames.length > 1 && !dto.confirm) {
      throw new BadRequestException(
        `Running a command against ${dto.deviceNames.length} devices requires confirm: true`,
      );
    }
    return this.commandExecution.executeOnGroup(
      environmentId,
      req.actor,
      dto.deviceNames,
      dto.command,
      dto.timeoutMs,
      dto.concurrency,
    );
  }

  /** Shared by exec/exec-group — creates the same `AiPendingAction` row
   * (and thus appears in the same approval queue, approved through the
   * same endpoint) the native chat assistant uses, so a human sees and
   * decides every agent-proposed action in one place regardless of
   * which AI surface proposed it. */
  private proposeForApproval(
    environmentId: string,
    toolName: string,
    toolInput: Record<string, unknown>,
    classification: AiActionClassification,
    requestedBy: string,
  ) {
    return this.proposals
      .propose({ environmentId, toolName, toolInput, classification, requestedBy })
      .then((pending) => ({
        pending: true as const,
        pendingActionId: pending.id,
        classification,
        expiresAt: pending.expiresAt,
        message: `This ${classification === AiActionClassification.DESTRUCTIVE ? "destructive" : "administrative"} action requires human approval in TRACE's dashboard (Settings → Pending approvals) before it will run. It has NOT been executed.`,
      }));
  }

  @Requires("audit.read")
  @Get("runs")
  listRuns(@Param("environmentId") environmentId: string, @Query("limit") limit?: string) {
    return this.commandExecution.listRuns(environmentId, limit ? Number(limit) : undefined);
  }

  @Requires("audit.read")
  @Get("runs/:runId")
  getRun(@Param("environmentId") environmentId: string, @Param("runId") runId: string) {
    return this.commandExecution.getRun(environmentId, runId);
  }

  /** Scoped to the environment in the URL, and not available to an
   * AI/MCP actor: no agent tool cancels runs, so the only way one would
   * reach this route is by steering another call's path here. */
  @Requires("command.execute")
  @Post("runs/:runId/cancel")
  async cancel(@Req() req: InfraAuthenticatedRequest, @Param("environmentId") environmentId: string, @Param("runId") runId: string) {
    if (isMcpActor(req.actor)) {
      throw new ForbiddenException("Cancelling a command run must be done by a human operator in TRACE.");
    }
    const cancelled = await this.commandExecution.cancel(environmentId, runId, req.actor);
    return { cancelled };
  }
}
