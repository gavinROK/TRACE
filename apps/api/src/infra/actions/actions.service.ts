import { ForbiddenException, Inject, Injectable } from "@nestjs/common";
import { AccessResolverService, assertUnchanged, bindingOf, describeDestination, type AccessBinding } from "../access/access-resolver.service";
import { AuditLogService } from "../audit/audit-log.service";
import type { ActionResult } from "../connectors/connector.types";

/** Actions that disrupt a running workload — PRODUCT_SPEC.md section 12:
 * these need an explicit `confirm: true`, not just a valid session. A
 * plain `start` is left out: it can't disrupt anything that's already
 * stopped. Exported so the AI tool registry (ai/ai-tools.registry.ts)
 * classifies perform_action identically to this service, instead of
 * maintaining a second list that could drift out of sync. */
export const DESTRUCTIVE_ACTIONS = new Set(["stop", "shutdown", "reboot", "service_stop", "service_restart"]);

export interface ActionOptions {
  /** Present when this action is an approved AI/MCP proposal: it is
   * performed against exactly what was approved, or not at all. */
  approved?: { pendingActionId: string; target: AccessBinding };
}

@Injectable()
export class ActionsService {
  constructor(
    @Inject(AccessResolverService) private readonly access: AccessResolverService,
    @Inject(AuditLogService) private readonly auditLog: AuditLogService,
  ) {}

  async performAction(
    environmentId: string,
    actor: string,
    deviceId: string,
    action: string,
    params: Record<string, unknown> | undefined,
    confirmed: boolean,
    options: ActionOptions = {},
  ): Promise<ActionResult> {
    const deny = (reason: string, extra: Record<string, unknown> = {}) =>
      this.auditLog.record({
        environmentId,
        actor,
        action: `device.action.${action}`,
        targetType: "InfraDevice",
        targetId: deviceId,
        outcome: "denied",
        detail: { reason, ...extra },
      });

    if (DESTRUCTIVE_ACTIONS.has(action) && !confirmed) {
      await deny("missing confirm:true for a destructive action");
      throw new ForbiddenException(`"${action}" is destructive and requires confirm: true`);
    }

    // Decided once; the same object is checked against the approval and
    // then used for the call. Which connector, which address, which
    // guest, which credential — none of it is looked up twice.
    const access = await this.access.resolveById(environmentId, deviceId, "performAction");
    const { approved } = options;
    if (approved) {
      try {
        assertUnchanged(approved.target, bindingOf(access));
      } catch (error) {
        await deny(error instanceof Error ? error.message : "target changed after approval", { pendingActionId: approved.pendingActionId });
        throw error;
      }
    }

    // resolveById only returns a connector that implements performAction.
    const result = await access.connector.performAction!(
      { deviceId, host: access.destination, metadata: access.metadata, credential: access.credential },
      action,
      params,
    );

    await this.auditLog.record({
      environmentId,
      actor,
      action: `device.action.${action}`,
      targetType: "InfraDevice",
      targetId: deviceId,
      outcome: result.success ? "success" : "error",
      detail: {
        protocol: access.protocol,
        destination: describeDestination(access),
        credentialScope: access.credentialScope,
        params,
        detail: result.detail,
        ...(approved ? { pendingActionId: approved.pendingActionId } : {}),
      },
    });
    return result;
  }
}
