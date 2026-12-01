import { Inject, Injectable } from "@nestjs/common";
import { AiActionClassification } from "@prisma/client";
import { ExecutionBinderService } from "../access/execution-binder.service";
import type { ExecutionBinding } from "../access/execution-binding";
import { ApprovalsService } from "../approvals/approvals.service";
import { AuditLogService } from "../audit/audit-log.service";

export interface ProposalParams {
  conversationId?: string;
  environmentId: string;
  toolName: string;
  toolInput: Record<string, unknown>;
  classification: AiActionClassification;
  requestedBy: string;
}

/**
 * The way an AI surface (the native assistant, or an MCP client) puts a
 * device-affecting action in front of a person.
 *
 * It does one thing before handing the proposal to `ApprovalsService`:
 * it works out, now, exactly what the action would do — which device,
 * reached how, at what address, with which credential — and stores that
 * with the proposal. If that cannot be worked out, or the action is one
 * an AI may not propose, nothing is queued and the proposer is told why.
 *
 * `ApprovalsService` refuses to store a device-affecting action without
 * such a binding, so going around this service does not produce an
 * unbound approval; it produces an error.
 */
@Injectable()
export class ProposalsService {
  constructor(
    @Inject(ExecutionBinderService) private readonly binder: ExecutionBinderService,
    @Inject(ApprovalsService) private readonly approvals: ApprovalsService,
    @Inject(AuditLogService) private readonly auditLog: AuditLogService,
  ) {}

  async propose(params: ProposalParams) {
    let binding: ExecutionBinding | null;
    try {
      binding = await this.binder.bind(params.environmentId, params.toolName, params.toolInput);
    } catch (error) {
      await this.auditLog.record({
        environmentId: params.environmentId,
        actor: params.requestedBy,
        action: `ai.tool.${params.toolName}.proposed`,
        targetType: "AiPendingAction",
        outcome: "denied",
        detail: {
          classification: params.classification,
          source: params.conversationId ? "chat" : "mcp",
          reason: error instanceof Error ? error.message : "could not be bound to a target",
        },
      });
      throw error;
    }
    return this.approvals.create({ ...params, binding });
  }
}
