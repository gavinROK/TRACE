import { BadRequestException, ForbiddenException, GoneException, Inject, Injectable, NotFoundException } from "@nestjs/common";
import { AiActionClassification, AiPendingActionStatus } from "@prisma/client";
import { PrismaService } from "../../prisma/prisma.service";
import { canonicalJson } from "../access/digest";
import { BOUND_TOOLS, approvalTtlMs, type ExecutionBinding } from "../access/execution-binding";
import { AuditLogService } from "../audit/audit-log.service";
import { isMcpActor } from "../auth/mcp-actor";
import { AuthorizationService } from "../authz/authorization.service";
import { permissionForTool } from "../authz/tool-permissions";
import { redactSecretsDeep } from "../secret-redaction";

/**
 * Owns `AiPendingAction` — the hard enforcement point for "an AI
 * surface must never be able to approve its own pending action"
 * (originally PRODUCT_SPEC v0.3 section 5 for the native chat
 * assistant; TRACE v0.4 extends the same guarantee to an external MCP
 * client). That guarantee is structural, not a prompt instruction or a
 * client-side convention:
 *
 * - `create` is called from two places only: the native assistant's
 *   own tool-call loop (`ai/ai-chat.service.ts`, conversationId set),
 *   and the MCP-actor gate in `ConsoleController`/`ActionsController`
 *   (conversationId null, requestedBy "claude-mcp"). Neither caller
 *   has any code path from there to `decide`.
 * - `decide` is called from exactly one place: `AiController`'s POST
 *   `.../ai/pending-actions/:id/(approve|reject)` endpoint, which
 *   requires a real authenticated HTTP request through
 *   `TraceAccessGuard` — and that guard only ever assigns the
 *   `claude-mcp` actor from a request carrying the MCP bearer token,
 *   never from a request this service or an AI tool-call loop
 *   generates itself. `decide` additionally refuses a
 *   `claude-mcp`-prefixed `decidedBy` outright, as defense in depth
 *   against a future caller accidentally wiring that path.
 *
 * In short: an agent (native or MCP) can only ever *propose* a gated
 * action; only a real browser-session HTTP request can approve one.
 *
 * What an approval MEANS is also fixed here, when the action is
 * proposed (docs/adr/0001-approval-binding.md):
 *
 * - The stored input is exactly the proposed input. A proposal that the
 *   secret scrubber would alter is refused rather than stored altered —
 *   otherwise a person would approve one thing and another would run.
 * - A device-affecting action is bound to what it would do right then:
 *   which device, reached how, at what address, presenting which
 *   credential (`binding`, resolved by `ProposalsService`). Execution
 *   re-resolves and refuses if any of that has moved.
 * - Every proposal expires. An approval given late is a decision about
 *   a situation that may no longer exist.
 */
const EXPIRED_MESSAGE = "This action expired before it was approved, so nothing was run. Ask for it to be proposed again.";

@Injectable()
export class ApprovalsService {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(AuditLogService) private readonly auditLog: AuditLogService,
    @Inject(AuthorizationService) private readonly authz: AuthorizationService,
  ) {}

  async create(params: {
    conversationId?: string;
    environmentId: string;
    toolName: string;
    toolInput: Record<string, unknown>;
    classification: AiActionClassification;
    requestedBy: string;
    /** What a device-affecting action would do, resolved by
     * `ProposalsService` when it was proposed. Required for those. */
    binding?: ExecutionBinding | null;
  }) {
    const source = params.conversationId ? "chat" : "mcp";
    const refuse = async (reason: string): Promise<void> => {
      await this.auditLog.record({
        environmentId: params.environmentId,
        actor: params.requestedBy,
        action: `ai.tool.${params.toolName}.proposed`,
        targetType: "AiPendingAction",
        outcome: "denied",
        detail: { classification: params.classification, source, reason },
      });
    };

    // The queue never stores a secret, and what is approved must be
    // exactly what runs. Both hold only if the scrubber leaves the
    // input untouched — so an input it would change cannot be proposed.
    if (canonicalJson(redactSecretsDeep(params.toolInput)) !== canonicalJson(params.toolInput)) {
      await refuse("input contains secret-shaped text");
      throw new BadRequestException(
        "This request contains text TRACE treats as a secret (a key, token or password written inline). Secrets are never stored in the approval queue, and an approval must cover exactly what will run, so it cannot be proposed. Remove the inline secret, or have a person run it from the TRACE console.",
      );
    }

    // Structural, not a courtesy: an approval for something that acts
    // on a device cannot exist without a record of what it would act
    // on. A caller that skipped ProposalsService gets an error, never
    // an unbound approval.
    const binding = params.binding ?? null;
    if (BOUND_TOOLS.has(params.toolName) && (!binding || binding.targets.length === 0)) {
      await refuse("no execution binding");
      throw new Error(`"${params.toolName}" must be proposed through ProposalsService so that it is bound to a target`);
    }

    const pending = await this.prisma.aiPendingAction.create({
      data: {
        conversationId: params.conversationId,
        environmentId: params.environmentId,
        toolName: params.toolName,
        toolInput: params.toolInput as never,
        classification: params.classification,
        requestedBy: params.requestedBy,
        binding: (binding ?? undefined) as never,
        expiresAt: new Date(Date.now() + approvalTtlMs()),
      },
    });
    await this.auditLog.record({
      environmentId: params.environmentId,
      actor: params.requestedBy,
      action: `ai.tool.${params.toolName}.proposed`,
      targetType: "AiPendingAction",
      targetId: pending.id,
      outcome: "success",
      detail: {
        classification: params.classification,
        source,
        expiresAt: pending.expiresAt,
        ...(binding ? { targets: binding.targets.map((target) => ({ device: target.deviceName, via: target.provider, destination: target.destination, credentialScope: target.credentialScope })) } : {}),
      },
    });
    return pending;
  }

  async get(environmentId: string, pendingActionId: string) {
    const pending = await this.prisma.aiPendingAction.findFirst({ where: { id: pendingActionId, environmentId } });
    if (!pending) throw new NotFoundException("Pending action not found");
    // `expired` is computed, so a reader (the approval UI, an MCP
    // client polling its proposal) is told the truth even before the
    // row's status has been swept to EXPIRED.
    const expired = pending.status === AiPendingActionStatus.PENDING && (!pending.expiresAt || pending.expiresAt.getTime() <= Date.now());
    return { ...pending, expired };
  }

  async listPendingForConversation(conversationId: string) {
    return this.prisma.aiPendingAction.findMany({
      where: { conversationId, status: AiPendingActionStatus.PENDING, expiresAt: { gt: new Date() } },
      orderBy: { createdAt: "asc" },
    });
  }

  /** Every pending action in the environment regardless of source
   * (native chat conversation, or an external MCP client) — the single
   * place a human can go to see and decide everything waiting on them,
   * per TRACE v0.4's requirement that both AI surfaces share one
   * consistent approval queue rather than two separate ones. */
  async listPendingForEnvironment(environmentId: string) {
    await this.expireOverdue(environmentId);
    return this.prisma.aiPendingAction.findMany({
      where: { environmentId, status: AiPendingActionStatus.PENDING, expiresAt: { gt: new Date() } },
      orderBy: { createdAt: "asc" },
    });
  }

  /** Marks what can no longer be approved as EXPIRED, so the record
   * says what happened to it. A row with no expiry predates expiry and
   * is treated as overdue: nothing is approvable forever. */
  private async expireOverdue(environmentId: string, pendingActionId?: string): Promise<number> {
    const now = new Date();
    const expired = await this.prisma.aiPendingAction.updateMany({
      where: {
        environmentId,
        ...(pendingActionId ? { id: pendingActionId } : {}),
        status: AiPendingActionStatus.PENDING,
        OR: [{ expiresAt: null }, { expiresAt: { lte: now } }],
      },
      data: { status: AiPendingActionStatus.EXPIRED, decidedAt: now },
    });
    return expired.count;
  }

  /**
   * `decidedBy` must be a browser-session actor (`user:<id>`) — never
   * the MCP service-token actor and never anything an AI surface's own
   * turn could produce, since this method is reachable only from
   * AiController's dedicated approve/reject HTTP endpoints.
   */
  async decide(
    environmentId: string,
    pendingActionId: string,
    decidedBy: string,
    approve: boolean,
  ): Promise<{ toolName: string; toolInput: Record<string, unknown>; conversationId: string | null; binding: unknown }> {
    const pending = await this.get(environmentId, pendingActionId);
    if (pending.status === AiPendingActionStatus.EXPIRED) {
      // Already swept: the same answer as catching it expiring right now.
      throw new GoneException(EXPIRED_MESSAGE);
    }
    if (pending.status !== AiPendingActionStatus.PENDING) {
      throw new BadRequestException(`This action was already ${pending.status.toLowerCase()}`);
    }
    if (isMcpActor(decidedBy)) {
      // Defense in depth: neither the AI chat endpoints nor an MCP
      // request ever authenticate as a decider anyway (see
      // ai.controller.ts's guard usage), but an explicit refusal here
      // means this invariant survives even if a future route
      // accidentally allowed it.
      throw new ForbiddenException("An AI/service identity cannot approve its own pending action");
    }
    // Deciding takes the right to decide here — and approving takes the right to do the thing itself.
    // An approval is a person lending their own authority to a proposal; nobody can lend what they do not have.
    // Checked before the action is claimed, so a refusal leaves it pending for someone who may.
    await this.authz.assertEnvironment(decidedBy, environmentId, "approval.decide");
    const needed = approve ? permissionForTool(pending.toolName) : null;
    if (needed) await this.authz.assertEnvironment(decidedBy, environmentId, needed);

    // Claim it atomically: the status check above and this write are
    // two statements, so two approvals arriving together (a double
    // click, two tabs) could otherwise both pass the check — and both
    // callers would go on to execute the action.
    //
    // Expiry is part of the same claim, not a check before it: an
    // approval can only land on a row that is still pending AND still
    // inside its window at the moment of the write. Rejecting needs no
    // window — saying no to something stale is always fine.
    const now = new Date();
    const claimed = await this.prisma.aiPendingAction.updateMany({
      where: {
        id: pendingActionId,
        environmentId,
        status: AiPendingActionStatus.PENDING,
        ...(approve ? { expiresAt: { gt: now } } : {}),
      },
      data: {
        status: approve ? AiPendingActionStatus.APPROVED : AiPendingActionStatus.REJECTED,
        decidedBy,
        decidedAt: now,
      },
    });
    if (claimed.count !== 1) {
      if (approve && (await this.expireOverdue(environmentId, pendingActionId)) === 1) {
        await this.auditLog.record({
          environmentId,
          actor: decidedBy,
          action: `ai.tool.${pending.toolName}.expired`,
          targetType: "AiPendingAction",
          targetId: pending.id,
          outcome: "denied",
          detail: { classification: pending.classification, expiresAt: pending.expiresAt },
        });
        throw new GoneException(EXPIRED_MESSAGE);
      }
      throw new BadRequestException("This action was already decided");
    }
    await this.auditLog.record({
      environmentId,
      actor: decidedBy,
      action: `ai.tool.${pending.toolName}.${approve ? "approved" : "rejected"}`,
      targetType: "AiPendingAction",
      targetId: pending.id,
      outcome: "success",
      detail: { classification: pending.classification },
    });

    return {
      toolName: pending.toolName,
      toolInput: pending.toolInput as Record<string, unknown>,
      conversationId: pending.conversationId,
      binding: pending.binding ?? null,
    };
  }

  async recordResult(pendingActionId: string, result: unknown): Promise<void> {
    await this.prisma.aiPendingAction.update({
      where: { id: pendingActionId },
      data: { resultJson: redactSecretsDeep(result) as never },
    });
  }
}
