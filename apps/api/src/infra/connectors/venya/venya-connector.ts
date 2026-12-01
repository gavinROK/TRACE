import { Inject, Injectable } from "@nestjs/common";
import { InfraManagementProtocol, InfraOnlineState } from "@prisma/client";
import {
  ConnectorError,
  type CommandResult,
  type ConnectorCapability,
  type ConnectorTarget,
  type DiagnosticName,
  type DiagnosticResult,
  type HealthResult,
  type InfraConnector,
} from "../connector.types";
import {
  VenyaAbortedError,
  VenyaResponseTooLargeError,
  VenyaTimeoutError,
  VenyaUnreachableError,
  type VenyaClient,
  type VenyaRequestOptions,
} from "./venya-client";
import { VenyaSessionRegistry, type VenyaConnection } from "./venya-session.registry";
import { capStream } from "../../access/output-limits";

/** venya's executor rejects shell builtins and chaining metacharacters
 * structurally, and only runs binaries that resolve into trusted
 * directories — so a diagnostic here is exactly one absolute-path
 * binary, never a `a; b || c` pipeline like the SSH connector's. */
const OS_INFO_COMMAND = "/usr/bin/uname -a";
const SUPPORTED_DIAGNOSTICS: DiagnosticName[] = ["os_info"];

const HEALTH_TIMEOUT_MS = 10_000;
/** Generous on purpose: a cold executor has to start a sandbox first. */
const DIAGNOSTIC_TIMEOUT_MS = 60_000;
const MAX_OUTPUT_BYTES = 200_000;
const MAX_SECRETS_PER_COMMAND = 16;
const MAX_COMMAND_CHARS = 16_384;
/** Health checks, the pre-dispatch check and the status panel may share
 * one executor list for this long — a poll of N venya devices is then
 * one request to venya, not N. */
const EXECUTOR_LIST_MAX_AGE_MS = 5_000;
/** A diagnostic starts a sandbox; the same answer is reused this long. */
const OS_INFO_MAX_AGE_MS = 60_000;
const MAX_CACHED_DIAGNOSTICS = 256;
const MAY_HAVE_RUN = "TRACE stopped waiting, but venya may still be running it (check venya's audit log)";
const NOT_SENT = "it had not been sent to the executor yet, so nothing ran";
const SECRET_KEY = /^[A-Za-z0-9][A-Za-z0-9_.:@-]{0,127}$/;

/**
 * Splits venya's own leading flags off a console command, using the same
 * grammar as the venya CLI (`venya run --secret <key> [...] -- <command>`):
 * venya's flags come first, an optional `--` ends them, and everything
 * after belongs to the command venya runs. A secret is only ever NAMED
 * here — venya resolves it, injects it inside the sandbox as
 * /run/secrets/venya/<id>, and redacts it from the output. Its value never
 * exists in TRACE.
 */
export function parseVenyaCommand(input: string): { command: string; secretKeys: string[] } {
  if (input.length > MAX_COMMAND_CHARS) {
    throw new ConnectorError(`a venya command can be at most ${MAX_COMMAND_CHARS} characters`);
  }
  let rest = input.trim();
  const secretKeys: string[] = [];

  for (;;) {
    const flag = /^--secret(?:=|\s+)(\S+)\s*/.exec(rest);
    if (!flag) break;
    if (!SECRET_KEY.test(flag[1])) {
      throw new ConnectorError(`"--secret" must name a venya secret key (letters, digits, "_.:@-"), got ${JSON.stringify(flag[1].slice(0, 64))}`);
    }
    if (!secretKeys.includes(flag[1])) secretKeys.push(flag[1]);
    if (secretKeys.length > MAX_SECRETS_PER_COMMAND) {
      throw new ConnectorError(`a venya command can request at most ${MAX_SECRETS_PER_COMMAND} secrets`);
    }
    rest = rest.slice(flag[0].length);
  }
  if (/^--secret\b/.test(rest)) {
    throw new ConnectorError('"--secret" needs a venya secret key after it');
  }

  const separator = /^--(?:\s+|$)/.exec(rest);
  if (separator) rest = rest.slice(separator[0].length);
  rest = rest.trim();
  if (!rest) throw new ConnectorError("no command given to run on the venya executor");

  return { command: rest, secretKeys };
}

/**
 * TRACE connector for venya-enrolled executors (protocol VENYA_AGENT).
 * TRACE stays the control plane — operator auth, inventory, approvals,
 * audit — and venya keeps what it is built for: enrollment, mTLS, the
 * sandbox, and zero-knowledge secret injection. This class only speaks
 * venya's client-facing HTTP API, through the shared session registry.
 *
 * It adds no authorization of its own and is never a second approval
 * path: `executeCommand` is reached only through CommandExecutionService,
 * behind the same controller gate every other connector sits behind.
 * Behind THAT sits venya's own requirement — a session a human
 * authorized with a hardware key — which TRACE can use but never mint.
 *
 * Deliberately no `getMetrics`: venya runs commands in an ephemeral
 * sandbox, so load/uptime/memory read there would describe a
 * seconds-old microVM, not the host. The executor's heartbeat is the
 * honest liveness signal, and that is what `getHealth` reports.
 */
@Injectable()
export class VenyaConnector implements InfraConnector {
  readonly protocol = InfraManagementProtocol.VENYA_AGENT;
  private readonly osInfoCache = new Map<string, { at: number; result: DiagnosticResult }>();

  constructor(@Inject(VenyaSessionRegistry) private readonly sessions: VenyaSessionRegistry) {}

  getCapabilities(): ConnectorCapability[] {
    return ["getHealth", "runDiagnostic", "executeCommand"];
  }

  getSupportedDiagnostics(): DiagnosticName[] {
    return [...SUPPORTED_DIAGNOSTICS];
  }

  inspectCommand(command: string): { secretKeys: string[] } {
    return { secretKeys: parseVenyaCommand(command).secretKeys };
  }

  /**
   * ONLINE/OFFLINE come only from venya's own view of the executor. If
   * venya cannot be asked at all — session expired, core unreachable,
   * no session connected — the answer is UNKNOWN, never OFFLINE:
   * absence of a signal is not evidence the executor is down.
   */
  async getHealth(target: ConnectorTarget): Promise<HealthResult> {
    const checkedAt = new Date();
    try {
      const { client, executorId } = this.resolve(target);
      const executors = await client.listExecutors({ timeoutMs: HEALTH_TIMEOUT_MS, maxAgeMs: EXECUTOR_LIST_MAX_AGE_MS });
      const executor = executors.find((candidate) => candidate.id === executorId);

      if (!executor) {
        return { onlineState: InfraOnlineState.UNKNOWN, checkedAt, detail: `executor "${executorId}" is not registered with this venya core` };
      }
      // Only an executor venya itself calls active can be ONLINE here —
      // one that was revoked or deactivated may still be heartbeating.
      if (executor.status !== "active") {
        return { onlineState: InfraOnlineState.OFFLINE, checkedAt, detail: `executor is ${executor.status} in venya` };
      }
      if (executor.online) return { onlineState: InfraOnlineState.ONLINE, checkedAt };
      return {
        onlineState: InfraOnlineState.OFFLINE,
        checkedAt,
        detail: executor.last_heartbeat ? `no heartbeat since ${executor.last_heartbeat}` : "executor has never sent a heartbeat",
      };
    } catch (error) {
      return {
        onlineState: InfraOnlineState.UNKNOWN,
        checkedAt,
        detail: error instanceof Error ? error.message : "venya could not be queried",
      };
    }
  }

  async runDiagnostic(target: ConnectorTarget, name: DiagnosticName): Promise<DiagnosticResult> {
    if (!SUPPORTED_DIAGNOSTICS.includes(name)) {
      throw new ConnectorError(`the venya connector does not support the "${name}" diagnostic (supported: ${SUPPORTED_DIAGNOSTICS.join(", ")})`);
    }
    const { client, executorId } = this.resolve(target);

    // A diagnostic needs no approval, and each one makes venya start a
    // sandbox — so a repeated ask is answered from a recent result
    // rather than becoming an unthrottled way to start sandboxes.
    const cacheKey = `${client.getServerUrl()}\n${executorId}`;
    const cached = this.osInfoCache.get(cacheKey);
    if (cached && Date.now() - cached.at <= OS_INFO_MAX_AGE_MS) return cached.result;

    await this.assertExecutorActive(client, executorId, { timeoutMs: HEALTH_TIMEOUT_MS });
    // Read-only by construction: a fixed command, and no secrets requested.
    const run = await client.runCommand(executorId, OS_INFO_COMMAND, [], { timeoutMs: DIAGNOSTIC_TIMEOUT_MS });
    const failed = run.exit_code !== 0 ? `\n# the command exited with status ${run.exit_code}` : "";
    const { output, truncated } = capOutput(
      `# venya executor "${executorId}" — reported from inside its sandboxed execution environment\n${run.stdout || run.stderr}${failed}`,
    );
    const result: DiagnosticResult = { name, collectedAt: new Date(), output, truncated };
    if (run.exit_code === 0) {
      this.osInfoCache.set(cacheKey, { at: Date.now(), result });
      if (this.osInfoCache.size > MAX_CACHED_DIAGNOSTICS) this.osInfoCache.delete(this.osInfoCache.keys().next().value as string);
    }
    return result;
  }

  async executeCommand(
    target: ConnectorTarget,
    command: string,
    options: { timeoutMs: number; signal?: AbortSignal },
  ): Promise<CommandResult> {
    const parsed = parseVenyaCommand(command);
    const { client, executorId } = this.resolve(target);

    // One deadline for the whole run, however many steps it takes.
    const deadlineAt = Date.now() + options.timeoutMs;
    const left = (): VenyaRequestOptions => ({ timeoutMs: Math.max(deadlineAt - Date.now(), 1), signal: options.signal });

    // Until venya has accepted the command for an executor, nothing can
    // have run; after that, a failure does not mean it didn't.
    let sent = false;
    try {
      await this.assertExecutorActive(client, executorId, left());
      const sessionId = await client.createSession(executorId, parsed.secretKeys, left());
      sent = true;
      const result = await client.execute(executorId, sessionId, parsed.command, left());
      return {
        exitCode: result.exit_code,
        stdout: capStream(result.stdout),
        stderr: withRedactionNote(capStream(result.stderr), result.masked_count),
        timedOut: false,
      };
    } catch (error) {
      // TRACE can stop waiting, but it cannot reach into venya's sandbox
      // to stop the command — say which of the two happened.
      if (error instanceof VenyaTimeoutError) {
        return { exitCode: null, stdout: "", stderr: `command timed out — ${sent ? MAY_HAVE_RUN : NOT_SENT}`, timedOut: true };
      }
      if (error instanceof VenyaAbortedError) {
        return { exitCode: null, stdout: "", stderr: `command cancelled — ${sent ? MAY_HAVE_RUN : NOT_SENT}`, timedOut: false, cancelled: true };
      }
      if (sent && (error instanceof VenyaUnreachableError || error instanceof VenyaResponseTooLargeError)) {
        return {
          exitCode: null,
          stdout: "",
          stderr: `${error.message} — this happened after the command was sent, so it may have run. Check venya's audit log before running it again.`,
          timedOut: false,
        };
      }
      throw error;
    }
  }

  /** Commands and diagnostics go only to an executor venya currently
   * lists as active. venya enforces this too; checking here gives a
   * clear refusal before anything is dispatched. */
  private async assertExecutorActive(client: VenyaClient, executorId: string, options: VenyaRequestOptions): Promise<void> {
    const executors = await client.listExecutors({ timeoutMs: options.timeoutMs, maxAgeMs: EXECUTOR_LIST_MAX_AGE_MS });
    const executor = executors.find((candidate) => candidate.id === executorId);
    if (!executor) throw new ConnectorError(`executor "${executorId}" is not registered with this venya core`);
    if (executor.status !== "active") {
      throw new ConnectorError(`executor "${executorId}" is ${executor.status} in venya — commands are only sent to active executors`);
    }
  }

  private resolve(target: ConnectorTarget): { client: VenyaClient; executorId: string } {
    const credential = target.credential;
    if (!credential || credential.protocol !== InfraManagementProtocol.VENYA_AGENT) {
      throw new ConnectorError(`no venya session is connected for device ${target.deviceId} — connect venya in TRACE first`);
    }
    const payload = credential.payload as Partial<VenyaConnection>;
    if (typeof payload.serverUrl !== "string" || !payload.serverUrl || typeof payload.accessToken !== "string" || !payload.accessToken) {
      throw new ConnectorError("the stored venya session is incomplete — reconnect venya in TRACE");
    }
    // A venya device's address IS its executor id (venya requires that id
    // to be the executor's resolvable hostname); every TRACE service
    // builds target.host from the device's first recorded address.
    if (!target.host) {
      throw new ConnectorError(`device ${target.deviceId} has no venya executor id recorded as its address`);
    }
    return {
      client: this.sessions.clientFor({
        serverUrl: payload.serverUrl,
        accessToken: payload.accessToken,
        caCertPath: typeof payload.caCertPath === "string" ? payload.caCertPath : undefined,
        credentialId: credential.id,
      }),
      executorId: target.host,
    };
  }
}

function capOutput(text: string): { output: string; truncated: boolean } {
  if (Buffer.byteLength(text, "utf8") <= MAX_OUTPUT_BYTES) return { output: text, truncated: false };
  return { output: `${text.slice(0, MAX_OUTPUT_BYTES)}\n...[truncated]`, truncated: true };
}

/** A redaction is venya working as designed — surface that it happened
 * (never what was redacted) so the operator isn't left guessing why the
 * output contains [REDACTED:…] markers. */
function withRedactionNote(stderr: string, maskedCount: number): string {
  if (maskedCount <= 0) return stderr;
  const note = `[venya redacted ${maskedCount} secret occurrence${maskedCount === 1 ? "" : "s"} from this output]`;
  if (!stderr) return note;
  return `${stderr}${stderr.endsWith("\n") ? "" : "\n"}${note}`;
}
