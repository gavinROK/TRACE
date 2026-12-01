import { BadRequestException, ConflictException, Inject, Injectable } from "@nestjs/common";
import type { AccessBinding } from "./access-binding";
import { AccessResolverService, bindingOf } from "./access-resolver.service";
import { digestOf } from "./digest";
import { MAX_GROUP_TARGETS, type ApprovalContext, type ExecutionBinding } from "./execution-binding";
import { clampCommandTimeout } from "./output-limits";

export { BOUND_TOOLS, MAX_GROUP_TARGETS, approvalTtlMs } from "./execution-binding";
export type { ApprovalContext, ExecutionBinding } from "./execution-binding";

/**
 * Resolves, at proposal time, exactly what a device-affecting action
 * would do — and refuses to bind (so the action cannot be proposed) when
 * that cannot be established, or when the action is one an AI may not
 * propose at all. At execution time, checks that what is about to run is
 * what was bound.
 */
@Injectable()
export class ExecutionBinderService {
  constructor(@Inject(AccessResolverService) private readonly access: AccessResolverService) {}

  async bind(environmentId: string, toolName: string, input: Record<string, unknown>): Promise<ExecutionBinding | null> {
    if (toolName === "execute_command") {
      const command = requireText(input, "command");
      const target = await this.access.resolveByName(environmentId, requireText(input, "deviceName"), "executeCommand");
      assertNoProviderSecrets(inspect(target.connector, command), target.deviceName);
      assertHostIdentified(target);
      return { version: 1, kind: "command", digest: digestOf({ command }), timeoutMs: clampCommandTimeout(input.timeoutMs), targets: [bindingOf(target)] };
    }

    if (toolName === "execute_group_command") {
      const command = requireText(input, "command");
      const names = requireNames(input);
      const targets: AccessBinding[] = [];
      for (const name of names) {
        const target = await this.access.resolveByName(environmentId, name, "executeCommand");
        assertNoProviderSecrets(inspect(target.connector, command), target.deviceName);
        assertHostIdentified(target);
        targets.push(bindingOf(target));
      }
      return { version: 1, kind: "command", digest: digestOf({ command }), timeoutMs: clampCommandTimeout(input.timeoutMs), targets };
    }

    if (toolName === "perform_action") {
      const action = requireText(input, "action");
      const target = await this.access.resolveById(environmentId, requireText(input, "deviceId"), "performAction");
      return { version: 1, kind: "action", digest: digestOf({ action, params: input.params ?? null }), targets: [bindingOf(target)] };
    }

    return null;
  }

  /**
   * The binding an approved tool call must run under, checked against
   * the input that is about to run. A device-affecting tool with no
   * usable binding (a row from before bindings existed, or a damaged
   * one), or whose input no longer matches it, is refused: fail closed,
   * propose it again.
   */
  verify(toolName: string, input: Record<string, unknown>, approval: ApprovalContext | undefined): ExecutionBinding {
    const binding = approval?.binding as Partial<ExecutionBinding> | null | undefined;
    if (
      !approval?.pendingActionId ||
      !binding ||
      binding.version !== 1 ||
      (binding.kind !== "command" && binding.kind !== "action") ||
      typeof binding.digest !== "string" ||
      !Array.isArray(binding.targets) ||
      binding.targets.length === 0
    ) {
      throw new ConflictException(`This "${toolName}" action carries no record of what it was approved against, so it cannot be run. Propose it again.`);
    }
    const bound = binding as ExecutionBinding;
    const mismatch = () => new ConflictException(`This "${toolName}" action is not the one that was approved, so it was not run. Propose it again.`);

    if (toolName === "execute_command") {
      if (bound.kind !== "command" || bound.digest !== digestOf({ command: input.command })) throw mismatch();
      if (bound.targets.length !== 1 || bound.targets[0].deviceName !== input.deviceName) throw mismatch();
    } else if (toolName === "execute_group_command") {
      if (bound.kind !== "command" || bound.digest !== digestOf({ command: input.command })) throw mismatch();
      const names = Array.isArray(input.deviceNames) ? input.deviceNames : [];
      if (names.length !== bound.targets.length || bound.targets.some((target, index) => target.deviceName !== names[index])) throw mismatch();
    } else if (toolName === "perform_action") {
      if (bound.kind !== "action" || bound.digest !== digestOf({ action: input.action, params: input.params ?? null })) throw mismatch();
      if (bound.targets.length !== 1 || bound.targets[0].deviceId !== input.deviceId) throw mismatch();
    } else {
      throw mismatch();
    }
    return bound;
  }
}

function inspect(connector: { inspectCommand?(command: string): { secretKeys: string[] } }, command: string): string[] {
  // A command the provider cannot parse is one it will refuse to run;
  // let that refusal speak for itself when the command is executed.
  try {
    return connector.inspectCommand?.(command).secretKeys ?? [];
  } catch {
    return [];
  }
}

/**
 * A command that names provider-held secrets cannot be proposed by an AI.
 * The provider redacts exact copies of a secret from output; it cannot
 * stop a command from sending the secret somewhere, or printing it in
 * another form. So the rule is about who may write such a command at
 * all, not about cleaning up afterwards.
 */
export function assertNoProviderSecrets(secretKeys: string[], deviceName: string): void {
  if (secretKeys.length === 0) return;
  throw new BadRequestException(
    `A command that uses stored secrets directly (--secret) can only be written and run by a person, in the TRACE console — it cannot be proposed for "${deviceName}" by an AI or MCP client.`,
  );
}

/**
 * An approval is held to the identity the host has proved. Over direct
 * SSH that is its host key — and until TRACE has connected once there
 * is none on record, so an approval would be held to an address alone.
 * A person makes first contact; then agents can propose.
 */
function assertHostIdentified(target: AccessBinding): void {
  if (target.protocol !== "SSH" || target.provider !== "DIRECT" || target.hostIdentity) return;
  throw new BadRequestException(
    `TRACE has not connected to "${target.deviceName}" yet, so it has no record of that host's identity to hold an approval to. Have a person run a health check or a command on it first.`,
  );
}

function requireText(input: Record<string, unknown>, key: string): string {
  const value = input[key];
  if (typeof value !== "string" || value.length === 0) throw new BadRequestException(`"${key}" is required`);
  return value;
}

function requireNames(input: Record<string, unknown>): string[] {
  const names = input.deviceNames;
  if (!Array.isArray(names) || names.length === 0 || names.some((name) => typeof name !== "string" || !name)) {
    throw new BadRequestException('"deviceNames" must be a non-empty list of device names');
  }
  if (names.length > MAX_GROUP_TARGETS) throw new BadRequestException(`A command can be proposed for at most ${MAX_GROUP_TARGETS} devices at once`);
  if (new Set(names).size !== names.length) throw new BadRequestException('"deviceNames" lists a device more than once');
  return names as string[];
}
