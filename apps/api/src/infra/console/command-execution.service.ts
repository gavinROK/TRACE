import {
  BadRequestException,
  ConflictException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
} from "@nestjs/common";
import { InfraCommandStatus } from "@prisma/client";
import { PrismaService } from "../../prisma/prisma.service";
import {
  AccessResolverService,
  assertUnchanged,
  bindingOf,
  describeDestination,
  type AccessBinding,
  type ResolvedAccess,
} from "../access/access-resolver.service";
import { MAX_GROUP_TARGETS, assertNoProviderSecrets } from "../access/execution-binder.service";
import { MAX_COMMAND_LENGTH, MAX_COMMAND_TIMEOUT_MS, capStream, clampCommandTimeout } from "../access/output-limits";
import { AuditLogService } from "../audit/audit-log.service";
import type { CommandResult } from "../connectors/connector.types";
import { InfraDevicesService } from "../devices/devices.service";
import { runWithConcurrency } from "./concurrency";

const DEFAULT_GROUP_CONCURRENCY = 4;
/** How long past its own timeout a connector is given to come back
 * before this service stops waiting for it. */
const DEADLINE_GRACE_MS = 5_000;
/** How long past that a run may still say RUNNING before it is taken to
 * have been lost (a restart, a crash) rather than merely slow. */
const RECONCILE_GRACE_MS = 15_000;
const RECONCILE_EVERY_MS = 60_000;
const RECONCILE_BATCH = 500;

const ACTIVE_STATUSES = [InfraCommandStatus.RUNNING, InfraCommandStatus.PENDING];

const INTERRUPTED_NOTE =
  "TRACE stopped tracking this command before it finished (the TRACE API was restarted or lost the run). It is not known whether the command completed on the device — check the device before running it again.";

/** An approved AI/MCP proposal, and the target it was approved against. */
export interface ApprovedExecution {
  pendingActionId: string;
  target: AccessBinding;
}

export interface ExecutionOptions {
  /** Present when this run is an approved AI/MCP proposal: it runs
   * against exactly what was approved, or not at all. */
  approved?: ApprovedExecution;
}

/**
 * The backend execution engine behind both the frontend's command
 * console and (via the same service) the MCP server's
 * trace_execute_command/trace_execute_group_command tools — one engine,
 * one audit trail, no matter which caller triggered it
 * (PRODUCT_SPEC.md section 11: "Do not build independent duplicate
 * management implementations"). Every run is persisted as an
 * InfraCommandRun before it starts, so a crash mid-command still leaves
 * a RUNNING row — which `reconcileInterrupted` later marks INTERRUPTED,
 * so it never looks like a command that is still going.
 *
 * What this service guarantees about a run (docs/adr/0002-execution-limits.md):
 *
 * - How the device is reached is decided once, here, and the command is
 *   sent using that same decision — nothing is looked up a second time.
 * - An approved proposal is compared against what was approved before
 *   anything is sent, and refused if the target moved.
 * - Time is bounded (a clamped timeout, plus a backstop in case a
 *   connector does not honour it), output is bounded, and the number of
 *   commands in flight is bounded per device and overall.
 * - A command that names provider-held secrets is never run for an AI,
 *   and its output is never stored.
 */
@Injectable()
export class CommandExecutionService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(CommandExecutionService.name);
  private readonly abortControllers = new Map<string, AbortController>();
  private readonly inFlightPerDevice = new Map<string, number>();
  private inFlight = 0;
  private reconcileTimer?: NodeJS.Timeout;

  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(AccessResolverService) private readonly access: AccessResolverService,
    @Inject(InfraDevicesService) private readonly devicesService: InfraDevicesService,
    @Inject(AuditLogService) private readonly auditLog: AuditLogService,
  ) {}

  onApplicationBootstrap(): void {
    void this.reconcileInterrupted().catch((error: unknown) => this.logger.warn(`Could not reconcile interrupted command runs: ${describe(error)}`));
    this.reconcileTimer = setInterval(() => {
      void this.reconcileInterrupted().catch((error: unknown) => this.logger.warn(`Could not reconcile interrupted command runs: ${describe(error)}`));
    }, RECONCILE_EVERY_MS);
    this.reconcileTimer.unref();
  }

  onModuleDestroy(): void {
    if (this.reconcileTimer) clearInterval(this.reconcileTimer);
    // Stop waiting on anything in flight; each run records itself as
    // cancelled on the way out.
    for (const controller of this.abortControllers.values()) controller.abort();
  }

  async executeOnDevice(environmentId: string, actor: string, deviceName: string, command: string, timeoutMs?: number, options: ExecutionOptions = {}) {
    // resolveByName throws NotFoundException for an unknown name, and the
    // schema's (environmentId, name) unique index guarantees this can
    // never resolve to more than one device — see devices.service.ts.
    const device = await this.devicesService.resolveByName(environmentId, deviceName);
    if (typeof command !== "string" || command.length === 0 || command.length > MAX_COMMAND_LENGTH) {
      throw new BadRequestException(`A command must be between 1 and ${MAX_COMMAND_LENGTH} characters`);
    }
    const timeout = clampCommandTimeout(timeoutMs);
    const { approved } = options;

    // Decide how the device is reached — once. Everything below uses
    // this object: the checks, the record, and the call itself.
    let access: ResolvedAccess | undefined;
    let unresolved: unknown;
    try {
      access = await this.access.resolve(environmentId, device, "executeCommand");
    } catch (error) {
      unresolved = error;
    }
    const secretKeys = access ? secretKeysOf(access, command) : [];

    if (approved) {
      try {
        if (!access) {
          throw new ConflictException(
            `"${device.name}" can no longer be reached the way it was when this action was proposed (${describe(unresolved)}). Nothing was run — propose the action again.`,
          );
        }
        assertUnchanged(approved.target, bindingOf(access));
        // Refused when it was proposed; refused again here, so the rule
        // does not depend on the proposal path having been the only way in.
        assertNoProviderSecrets(secretKeys, device.name);
      } catch (error) {
        await this.auditLog.record({
          environmentId,
          actor,
          action: "console.exec",
          targetType: "InfraDevice",
          targetId: device.id,
          outcome: "denied",
          detail: { command, reason: describe(error), pendingActionId: approved.pendingActionId },
        });
        throw error;
      }
    }

    const release = await this.admit(environmentId, actor, device, command);
    let run: { id: string };
    try {
      run = await this.prisma.infraCommandRun.create({
        data: {
          environmentId,
          deviceId: device.id,
          targetLabel: device.name,
          command,
          status: InfraCommandStatus.RUNNING,
          requestedBy: actor,
          startedAt: new Date(),
          timeoutMs: timeout,
          destination: access ? describeDestination(access) : null,
          secretBearing: secretKeys.length > 0,
        },
      });
    } catch (error) {
      release();
      throw error;
    }

    const controller = new AbortController();
    this.abortControllers.set(run.id, controller);
    const context = {
      runId: run.id,
      ...(access ? { protocol: access.protocol, destination: describeDestination(access), credentialScope: access.credentialScope } : {}),
      ...(secretKeys.length > 0 ? { secretKeys } : {}),
      ...(approved ? { pendingActionId: approved.pendingActionId } : {}),
    };

    try {
      if (!access) throw unresolved;
      const result = await this.runBounded(access, command, timeout, controller);
      // The device was reached (whatever the command's own exit status).
      await this.access.recordContact(access);

      const status = result.cancelled
        ? InfraCommandStatus.CANCELLED
        : result.timedOut
          ? InfraCommandStatus.TIMED_OUT
          : result.exitCode === 0
            ? InfraCommandStatus.SUCCEEDED
            : InfraCommandStatus.FAILED;

      const stdout = capStream(result.stdout ?? "");
      const stderr = capStream(result.stderr ?? "");
      // A command given a secret can put that secret in its output in
      // any form it likes; no scrubber can promise otherwise. So the
      // output of such a run goes to the person who ran it, once, and
      // is not kept — not in the history, not in a backup, not anywhere
      // a later reader (or an AI) could come across it.
      const kept = secretKeys.length > 0 ? { stdout: null, stderr: null } : { stdout, stderr };

      const updated = await this.prisma.infraCommandRun.update({
        where: { id: run.id },
        data: { status, exitCode: result.exitCode, ...kept, finishedAt: new Date() },
      });

      await this.auditLog.record({
        environmentId,
        actor,
        action: "console.exec",
        targetType: "InfraDevice",
        targetId: device.id,
        outcome: status === InfraCommandStatus.SUCCEEDED ? "success" : "error",
        detail: { command, status, ...context },
      });

      return { ...updated, stdout, stderr, outputStored: secretKeys.length === 0 };
    } catch (error) {
      const message = describe(error);
      if (access) await this.access.recordContact(access, error);
      const updated = await this.prisma.infraCommandRun.update({
        where: { id: run.id },
        data: { status: InfraCommandStatus.FAILED, stderr: message, finishedAt: new Date() },
      });
      await this.auditLog.record({
        environmentId,
        actor,
        action: "console.exec",
        targetType: "InfraDevice",
        targetId: device.id,
        outcome: "error",
        detail: { command, error: message, ...context },
      });
      // This message is TRACE's own account of why nothing came back —
      // not command output — so it is stored whatever the command was.
      return { ...updated, outputStored: true };
    } finally {
      this.abortControllers.delete(run.id);
      release();
    }
  }

  /**
   * Calls the connector with the access that was resolved, and stops
   * waiting if it has not come back shortly after its own timeout. A
   * connector is expected to honour `timeoutMs`; this is for the one
   * that does not, so a run can never stay RUNNING without limit.
   */
  private async runBounded(access: ResolvedAccess, command: string, timeoutMs: number, controller: AbortController): Promise<CommandResult> {
    if (controller.signal.aborted) {
      return { exitCode: null, stdout: "", stderr: "command cancelled before it was sent", timedOut: false, cancelled: true };
    }
    const executeCommand = access.connector.executeCommand;
    if (!executeCommand) throw new BadRequestException(`${access.protocol} connector does not support command execution`);

    const call = executeCommand.call(
      access.connector,
      { deviceId: access.deviceId, host: access.destination, credential: access.credential },
      command,
      { timeoutMs, signal: controller.signal },
    );
    let backstop: NodeJS.Timeout | undefined;
    const gaveUp = new Promise<CommandResult>((resolve) => {
      backstop = setTimeout(() => {
        controller.abort();
        resolve({
          exitCode: null,
          stdout: "",
          stderr: "TRACE stopped waiting: the command did not finish or report back within its time limit. It may still be running on the device.",
          timedOut: true,
        });
      }, timeoutMs + DEADLINE_GRACE_MS);
    });
    // If the backstop wins, the connector's promise is abandoned; it
    // must not surface later as an unhandled rejection.
    call.catch(() => undefined);
    try {
      return await Promise.race([call, gaveUp]);
    } finally {
      clearTimeout(backstop);
    }
  }

  /**
   * Bounded concurrency, per device and overall. Over the limit a
   * command is refused rather than queued: a queue hides load, holds
   * requests open, and makes "when will this run" unanswerable. Returns
   * the function that gives the slot back.
   */
  private async admit(environmentId: string, actor: string, device: { id: string; name: string }, command: string): Promise<() => void> {
    const perDevice = this.inFlightPerDevice.get(device.id) ?? 0;
    const refusal =
      this.inFlight >= maxConcurrentCommands()
        ? `TRACE is already running ${this.inFlight} commands, its limit. Wait for one to finish, or cancel one, then try again.`
        : perDevice >= maxConcurrentCommandsPerDevice()
          ? `"${device.name}" already has ${perDevice} commands running, the limit for one device. Wait for one to finish, or cancel one, then try again.`
          : undefined;
    if (refusal) {
      await this.auditLog.record({
        environmentId,
        actor,
        action: "console.exec",
        targetType: "InfraDevice",
        targetId: device.id,
        outcome: "denied",
        detail: { command, reason: refusal },
      });
      throw new HttpException(refusal, HttpStatus.TOO_MANY_REQUESTS);
    }

    this.inFlight += 1;
    this.inFlightPerDevice.set(device.id, perDevice + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.inFlight -= 1;
      const remaining = (this.inFlightPerDevice.get(device.id) ?? 1) - 1;
      if (remaining > 0) this.inFlightPerDevice.set(device.id, remaining);
      else this.inFlightPerDevice.delete(device.id);
    };
  }

  async executeOnGroup(
    environmentId: string,
    actor: string,
    deviceNames: string[],
    command: string,
    timeoutMs?: number,
    concurrency = DEFAULT_GROUP_CONCURRENCY,
    options: { approved?: { pendingActionId: string; targets: AccessBinding[] } } = {},
  ) {
    if (deviceNames.length > MAX_GROUP_TARGETS) {
      throw new BadRequestException(`A command can be run against at most ${MAX_GROUP_TARGETS} devices at once`);
    }
    const timeout = clampCommandTimeout(timeoutMs);
    const width = Math.min(Math.max(1, Math.floor(Number.isFinite(concurrency) ? concurrency : DEFAULT_GROUP_CONCURRENCY)), maxConcurrentCommands());
    const { approved } = options;

    // One device name failing to resolve (typo, wrong environment) must
    // never abort the rest of the batch — unlike the single-device
    // executeOnDevice, which throws so a single bad name 404s cleanly.
    return runWithConcurrency(deviceNames, width, async (deviceName) => {
      try {
        let execution: ExecutionOptions = {};
        if (approved) {
          const target = approved.targets.find((candidate) => candidate.deviceName === deviceName);
          if (!target) throw new ConflictException(`"${deviceName}" was not among the devices this action was approved for, so nothing was run on it.`);
          execution = { approved: { pendingActionId: approved.pendingActionId, target } };
        }
        return await this.executeOnDevice(environmentId, actor, deviceName, command, timeout, execution);
      } catch (error) {
        const message = describe(error);
        await this.auditLog.record({
          environmentId,
          actor,
          action: "console.exec",
          targetType: "InfraDevice",
          outcome: "error",
          detail: { command, deviceName, error: message },
        });
        return {
          id: null,
          environmentId,
          deviceId: null,
          targetLabel: deviceName,
          command,
          status: InfraCommandStatus.FAILED,
          exitCode: null,
          stdout: null,
          stderr: message,
          requestedBy: actor,
          startedAt: null,
          finishedAt: new Date(),
          timeoutMs: timeout,
          createdAt: new Date(),
          destination: null,
          secretBearing: false,
          outputStored: true,
        };
      }
    });
  }

  /**
   * Asks a run in flight to stop. What that means on the device depends
   * on what carries the command: over SSH, TRACE asks the server to end
   * the process and closes the connection; through venya, TRACE stops
   * waiting and venya decides. `true` means the request was delivered
   * to a run this process is executing — the run's own record then
   * says how it ended. `false` means there was nothing here to stop.
   */
  async cancel(environmentId: string, runId: string, actor = "system"): Promise<boolean> {
    const run = await this.prisma.infraCommandRun.findFirst({
      where: { id: runId, environmentId },
      select: { id: true, deviceId: true, status: true, startedAt: true, createdAt: true, timeoutMs: true },
    });
    if (!run) throw new NotFoundException("Command run not found");

    const controller = this.abortControllers.get(runId);
    if (!controller) {
      // Nothing in this process is running it. If it still says it is
      // running and its time is up, it was lost — say so now rather
      // than leaving it for the next sweep.
      if (isActive(run.status) && isOverdue(run, new Date())) await this.markInterrupted([{ ...run, environmentId }]);
      return false;
    }
    controller.abort();
    await this.auditLog.record({
      environmentId,
      actor,
      action: "console.cancel",
      targetType: "InfraDevice",
      targetId: run.deviceId ?? undefined,
      outcome: "success",
      detail: { runId },
    });
    return true;
  }

  /**
   * A run that still says RUNNING after its time limit, and that this
   * process is not executing, was lost: the API restarted or crashed
   * with it in flight. It is marked INTERRUPTED — never SUCCEEDED or
   * FAILED, because TRACE does not know which — at start-up and
   * periodically. The rule is about time, not about "this process just
   * started", so it stays correct if more than one API process ever
   * shares the database.
   */
  async reconcileInterrupted(now = new Date()): Promise<number> {
    const candidates = await this.prisma.infraCommandRun.findMany({
      where: { status: { in: ACTIVE_STATUSES } },
      select: { id: true, environmentId: true, deviceId: true, startedAt: true, createdAt: true, timeoutMs: true },
      orderBy: { createdAt: "asc" },
      take: RECONCILE_BATCH,
    });
    const lost = candidates.filter((run) => !this.abortControllers.has(run.id) && isOverdue(run, now));
    return this.markInterrupted(lost, now);
  }

  private async markInterrupted(
    runs: { id: string; environmentId?: string; deviceId: string | null }[],
    now = new Date(),
  ): Promise<number> {
    if (runs.length === 0) return 0;
    const updated = await this.prisma.infraCommandRun.updateMany({
      where: { id: { in: runs.map((run) => run.id) }, status: { in: ACTIVE_STATUSES } },
      data: { status: InfraCommandStatus.INTERRUPTED, finishedAt: now, stderr: INTERRUPTED_NOTE },
    });
    for (const run of runs) {
      if (!run.environmentId) continue;
      await this.auditLog.record({
        environmentId: run.environmentId,
        actor: "system",
        action: "console.exec.interrupted",
        targetType: "InfraDevice",
        targetId: run.deviceId ?? undefined,
        outcome: "error",
        detail: { runId: run.id },
      });
    }
    if (updated.count > 0) this.logger.warn(`Marked ${updated.count} command run(s) INTERRUPTED: they were in flight when TRACE stopped tracking them.`);
    return updated.count;
  }

  async getRun(environmentId: string, runId: string) {
    const run = await this.prisma.infraCommandRun.findFirst({ where: { id: runId, environmentId } });
    if (!run) throw new NotFoundException("Command run not found");
    return present(run);
  }

  async listRuns(environmentId: string, limit = 100) {
    const take = Number.isFinite(limit) ? Math.min(Math.max(1, Math.floor(limit)), 500) : 100;
    const runs = await this.prisma.infraCommandRun.findMany({
      where: { environmentId },
      orderBy: { createdAt: "desc" },
      take,
    });
    return runs.map(present);
  }
}

/** A stored run, plus whether its output was kept. A run that used
 * secrets has none: see `executeOnDevice`. */
function present<T extends { secretBearing?: boolean | null }>(run: T): T & { outputStored: boolean } {
  return { ...run, outputStored: !run.secretBearing };
}

function secretKeysOf(access: ResolvedAccess, command: string): string[] {
  // A command the provider cannot parse is one it will refuse to run;
  // that refusal is reported when the command is executed.
  try {
    return access.connector.inspectCommand?.(command).secretKeys ?? [];
  } catch {
    return [];
  }
}

function isActive(status: InfraCommandStatus): boolean {
  return status === InfraCommandStatus.RUNNING || status === InfraCommandStatus.PENDING;
}

function isOverdue(run: { startedAt: Date | null; createdAt: Date; timeoutMs: number | null }, now: Date): boolean {
  const started = (run.startedAt ?? run.createdAt).getTime();
  const allowed = run.timeoutMs === null ? MAX_COMMAND_TIMEOUT_MS : clampCommandTimeout(run.timeoutMs);
  return started + allowed + DEADLINE_GRACE_MS + RECONCILE_GRACE_MS < now.getTime();
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : "Unknown error";
}

function intFromEnv(name: string, fallback: number, min: number, max: number): number {
  const configured = Number(process.env[name]);
  if (!Number.isFinite(configured) || configured <= 0) return fallback;
  return Math.min(Math.max(Math.floor(configured), min), max);
}

/** Commands in flight across the whole API process. */
export function maxConcurrentCommands(): number {
  return intFromEnv("TRACE_MAX_CONCURRENT_COMMANDS", 16, 1, 256);
}

/** Commands in flight against one device. */
export function maxConcurrentCommandsPerDevice(): number {
  return intFromEnv("TRACE_MAX_CONCURRENT_COMMANDS_PER_DEVICE", 2, 1, 32);
}
