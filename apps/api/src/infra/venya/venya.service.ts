import { ConflictException, Inject, Injectable, Logger } from "@nestjs/common";
import { InfraManagementProtocol, InfraOnlineState } from "@prisma/client";
import { PrismaService } from "../../prisma/prisma.service";
import { AuditLogService } from "../audit/audit-log.service";
import {
  VenyaApiError,
  VenyaConfigError,
  VenyaSessionExpiredError,
  VenyaTimeoutError,
  VenyaUnreachableError,
  type VenyaClient,
  type VenyaExecutorInfo,
  type VenyaSecretInfo,
} from "../connectors/venya/venya-client";
import { VenyaSessionRegistry, type VenyaConnection } from "../connectors/venya/venya-session.registry";
import { CredentialsService } from "../credentials/credentials.service";
import { InfraDevicesService } from "../devices/devices.service";
import { DevicePollingService } from "../monitoring/device-polling.service";
import { mapExecutorToDeviceDto } from "./venya-inventory.mapping";
import { VenyaLocalSessionReader } from "./venya-local-session";

export type VenyaConnectInput =
  /** Adopt the session `venya login` left on the machine TRACE runs on. */
  | { source: "local-cli"; caCertPath?: string }
  /** A server URL + token supplied by the operator. */
  | { source: "token"; serverUrl: string; accessToken: string; caCertPath?: string };

export interface VenyaSyncResult {
  discovered: number;
  /** executor ids newly added to inventory as VENYA_AGENT devices */
  imported: string[];
  /** executor ids that already had their venya device */
  alreadyPresent: string[];
  /** executor ids whose live probe came back ONLINE (now ENROLLED) */
  enrolled: string[];
  /** executor ids whose live probe did not come back ONLINE */
  notOnline: string[];
  /** executors venya does not consider active (revoked / never enrolled), or whose id TRACE won't use as a device name — not imported */
  skipped: { executorId: string; reason: string }[];
  /** executor ids that collide with an existing non-venya device of the same name — left untouched */
  conflicts: string[];
  /** executors that could not be imported because something failed on TRACE's side */
  failed: { executorId: string; reason: string }[];
  /** venya devices already in inventory whose executor venya no longer lists as active */
  noLongerActive: string[];
}

export interface VenyaConnectResult {
  state: "active";
  serverUrl: string;
  /** null when the session was stored but syncing executors failed — see `inventoryError`. */
  inventory: VenyaSyncResult | null;
  inventoryError?: string;
}

export type VenyaSessionState = "not_connected" | "active" | "expired" | "unreachable";

export interface VenyaStatus {
  state: VenyaSessionState;
  serverUrl?: string;
  detail?: string;
  executors?: {
    id: string;
    hostname: string;
    online: boolean;
    status: string;
    lastHeartbeat: string | null;
    version: string | null;
    /** The TRACE device mirroring this executor, if it has been imported. */
    deviceId: string | null;
  }[];
}

const SESSION_LABEL = "venya core session";
const STATUS_TIMEOUT_MS = 10_000;
/** What TRACE will accept as a device name coming from venya. */
const EXECUTOR_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,252}$/;

/**
 * The lifecycle of TRACE's connection to a venya core: connect (store a
 * human-authorized session), sync (mirror venya's executors into the
 * device inventory), status, and disconnect.
 *
 * Division of labour, unchanged from the connector: venya owns
 * enrollment, certificates, the sandbox, and secrets; TRACE only tracks
 * each executor as a VENYA_AGENT device so it shows up in the dashboard
 * and topology and can be driven through the normal
 * connector/approval/audit paths.
 *
 * The session is stored ONCE per environment, as a VENYA_AGENT credential
 * with no deviceId — every venya device resolves it through
 * CredentialsService's environment-level fallback, so the token lives in
 * exactly one encrypted row. That row is a managed credential: only this
 * service can create one, and only sync can create the devices that use
 * it. A venya session is human-authorized and hard-capped by venya (4h
 * by default): when it ends, TRACE reports "expired" and waits for the
 * operator to connect again. It never tries to renew that authorization
 * itself.
 */
@Injectable()
export class VenyaService {
  private readonly logger = new Logger(VenyaService.name);

  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(InfraDevicesService) private readonly devices: InfraDevicesService,
    @Inject(CredentialsService) private readonly credentials: CredentialsService,
    @Inject(DevicePollingService) private readonly polling: DevicePollingService,
    @Inject(VenyaSessionRegistry) private readonly sessions: VenyaSessionRegistry,
    @Inject(VenyaLocalSessionReader) private readonly localSession: VenyaLocalSessionReader,
    @Inject(AuditLogService) private readonly auditLog: AuditLogService,
  ) {}

  /** Stores a venya session for this environment (replacing any earlier
   * one — this is also how an expired session is renewed) and mirrors
   * venya's executors into inventory. Nothing is stored unless the
   * session actually works; once it is stored, a failure to sync is
   * reported as exactly that, not as a failure to connect. */
  async connect(environmentId: string, actor: string, input: VenyaConnectInput): Promise<VenyaConnectResult> {
    let client: VenyaClient;
    let executors: VenyaExecutorInfo[];
    try {
      const connection = this.resolveConnection(input);
      client = this.sessions.clientFor(connection);
      executors = await client.listExecutors();
      await this.storeSession(environmentId, connection, client);
    } catch (error) {
      await this.auditLog.record({
        environmentId,
        actor,
        action: "venya.session.connect",
        targetType: "InfraEnvironment",
        targetId: environmentId,
        outcome: "error",
        // venya's/TRACE's own wording, scrubbed of token material by the client.
        detail: { source: input.source, error: describe(error) },
      });
      throw error;
    }

    const serverUrl = client.getServerUrl();
    await this.auditLog.record({
      environmentId,
      actor,
      action: "venya.session.connect",
      targetType: "InfraEnvironment",
      targetId: environmentId,
      outcome: "success",
      detail: { source: input.source, serverUrl, executors: executors.length },
    });

    try {
      return { state: "active", serverUrl, inventory: await this.syncInventory(environmentId, actor, executors) };
    } catch (error) {
      const reason = describe(error);
      await this.auditLog.record({
        environmentId,
        actor,
        action: "venya.inventory.sync",
        targetType: "InfraEnvironment",
        targetId: environmentId,
        outcome: "error",
        detail: { error: reason },
      });
      return {
        state: "active",
        serverUrl,
        inventory: null,
        inventoryError: `venya is connected, but its executors could not be synced into inventory (${reason}). Use "Sync executors" to try again.`,
      };
    }
  }

  /** Re-mirrors venya's executors using the stored session. */
  async sync(environmentId: string, actor: string): Promise<VenyaSyncResult> {
    const client = await this.requireClient(environmentId);
    const executors = await client.listExecutors();
    return this.syncInventory(environmentId, actor, executors);
  }

  /** Never throws for a venya-side problem: "is the session still good?"
   * is the question, so expired/unreachable are answers, not errors.
   * A failure inside TRACE itself is still a failure. */
  async status(environmentId: string): Promise<VenyaStatus> {
    const connection = await this.storedConnection(environmentId);
    if (!connection) return { state: "not_connected" };

    const serverUrl = connection.serverUrl;
    let executors: VenyaExecutorInfo[];
    try {
      // Always asks venya: this is the operator's "is the session still
      // good?" check, so it must not be answered from a moment ago.
      executors = await this.sessions.clientFor(connection).listExecutors({ timeoutMs: STATUS_TIMEOUT_MS });
    } catch (error) {
      if (error instanceof VenyaSessionExpiredError) return { state: "expired", serverUrl, detail: error.message };
      if (error instanceof VenyaUnreachableError || error instanceof VenyaTimeoutError || error instanceof VenyaConfigError) {
        return { state: "unreachable", serverUrl, detail: error.message };
      }
      if (error instanceof VenyaApiError) {
        return { state: "unreachable", serverUrl, detail: `venya answered with an error (HTTP ${error.status}): ${error.detail}` };
      }
      throw error;
    }

    const devices = await this.devices.list(environmentId);
    return {
      state: "active",
      serverUrl,
      executors: executors.map((executor) => ({
        id: executor.id,
        hostname: executor.hostname,
        online: executor.online,
        status: executor.status,
        lastHeartbeat: executor.last_heartbeat,
        version: executor.version ?? null,
        deviceId: devices.find((device) => isVenyaDeviceFor(device, executor.id))?.id ?? null,
      })),
    };
  }

  /** Secret METADATA (keys, ids, purpose/username/executor hints) so an
   * operator — or an agent proposing a command for approval — can name
   * the right secret. venya never returns a value to anyone. */
  async listSecrets(environmentId: string): Promise<VenyaSecretInfo[]> {
    const client = await this.requireClient(environmentId);
    return client.listSecrets();
  }

  /** Makes TRACE stop using (and forget) the stored session. Devices
   * stay in inventory, and are marked UNKNOWN: with no session TRACE has
   * no way to know their state, so it stops showing the last one it saw.
   * This does not end the session inside venya — it lapses there on
   * venya's own schedule. */
  async disconnect(environmentId: string, actor: string): Promise<{ disconnected: boolean }> {
    const stored = (await this.credentials.listForEnvironment(environmentId)).filter(isEnvironmentVenyaCredential);
    for (const credential of stored) {
      this.sessions.forget({ credentialId: credential.id });
      await this.credentials.remove(environmentId, credential.id);
    }
    await this.prisma.infraDevice.updateMany({
      where: { environmentId, managementProtocols: { has: InfraManagementProtocol.VENYA_AGENT } },
      data: { onlineState: InfraOnlineState.UNKNOWN },
    });

    await this.auditLog.record({
      environmentId,
      actor,
      action: "venya.session.disconnect",
      targetType: "InfraEnvironment",
      targetId: environmentId,
      outcome: "success",
      detail: { removedCredentials: stored.length },
    });
    return { disconnected: stored.length > 0 };
  }

  private resolveConnection(input: VenyaConnectInput): VenyaConnection {
    if (input.source === "local-cli") {
      const local = this.localSession.read({ caCertPath: input.caCertPath });
      return { serverUrl: local.serverUrl, accessToken: local.accessToken, caCertPath: local.caCertPath };
    }
    // Same CA lookup either way, so a core behind a private CA works
    // whether its session was adopted from the CLI or supplied by hand.
    return { serverUrl: input.serverUrl, accessToken: input.accessToken.trim(), caCertPath: this.localSession.resolveCaCert(input.caCertPath) };
  }

  private async storedConnection(environmentId: string): Promise<VenyaConnection | undefined> {
    const credential = await this.credentials.getDecryptedForEnvironment(environmentId, InfraManagementProtocol.VENYA_AGENT);
    const payload = credential?.payload;
    if (!credential || !payload || typeof payload.serverUrl !== "string" || typeof payload.accessToken !== "string") return undefined;
    return {
      serverUrl: payload.serverUrl,
      accessToken: payload.accessToken,
      caCertPath: typeof payload.caCertPath === "string" ? payload.caCertPath : undefined,
      credentialId: credential.id,
    };
  }

  private async requireClient(environmentId: string): Promise<VenyaClient> {
    const connection = await this.storedConnection(environmentId);
    if (!connection) throw new ConflictException("venya is not connected for this environment — connect it first");
    return this.sessions.clientFor(connection);
  }

  /** Writes the new session before removing the old one, so there is
   * never a moment with no stored session. From the moment the row
   * exists the registry owns keeping it current — including a renewal
   * that happened while the row was being written. */
  private async storeSession(environmentId: string, connection: VenyaConnection, client: VenyaClient): Promise<void> {
    const previous = (await this.credentials.listForEnvironment(environmentId)).filter(isEnvironmentVenyaCredential);

    const storedToken = client.getAccessToken();
    const payload: Record<string, unknown> = { serverUrl: client.getServerUrl(), accessToken: storedToken };
    if (connection.caCertPath) payload.caCertPath = connection.caCertPath;
    const created = await this.credentials.create(
      environmentId,
      { label: SESSION_LABEL, protocol: InfraManagementProtocol.VENYA_AGENT, payload },
      { managed: true },
    );
    this.sessions.bind(connection, created.id, storedToken);

    for (const credential of previous) {
      this.sessions.forget({ credentialId: credential.id });
      await this.credentials.remove(environmentId, credential.id);
    }
    await this.sessions.flush();
  }

  private async syncInventory(environmentId: string, actor: string, executors: VenyaExecutorInfo[]): Promise<VenyaSyncResult> {
    const existing = await this.devices.list(environmentId);
    const result: VenyaSyncResult = {
      discovered: executors.length,
      imported: [],
      alreadyPresent: [],
      enrolled: [],
      notOnline: [],
      skipped: [],
      conflicts: [],
      failed: [],
      noLongerActive: [],
    };

    const active = new Set<string>();
    for (const executor of executors) {
      // Only executors venya itself considers enrolled and unrevoked.
      if (executor.status !== "active") {
        result.skipped.push({ executorId: executor.id.slice(0, 80), reason: executor.status });
        continue;
      }
      if (!EXECUTOR_ID.test(executor.id)) {
        result.skipped.push({ executorId: executor.id.slice(0, 80), reason: "its id cannot be used as a device name" });
        continue;
      }
      active.add(executor.id);

      // One executor failing must not stop the rest from being imported.
      try {
        let deviceId: string;
        const mirror = existing.find((device) => isVenyaDeviceFor(device, executor.id));
        if (mirror) {
          deviceId = mirror.id;
          result.alreadyPresent.push(executor.id);
        } else if (existing.some((device) => device.name === executor.id)) {
          // A different kind of device already owns this name. Changing
          // how an existing device is managed is the operator's call.
          result.conflicts.push(executor.id);
          continue;
        } else {
          const created = await this.devices.create(environmentId, mapExecutorToDeviceDto(executor), { managedBy: "venya-sync" });
          await this.prisma.infraDevice.update({ where: { id: created.id }, data: { discoverySource: "discovery:venya" } });
          deviceId = created.id;
          result.imported.push(executor.id);
        }

        // A device becomes ENROLLED only after a real, successful probe —
        // which is also what makes the scheduled poller start covering it.
        if (await this.probeOnline(environmentId, deviceId)) {
          await this.devices.markEnrolled(environmentId, deviceId, actor);
          result.enrolled.push(executor.id);
        } else {
          result.notOnline.push(executor.id);
        }
      } catch (error) {
        result.failed.push({ executorId: executor.id, reason: describe(error) });
      }
    }

    // Devices whose executor venya has since revoked, deactivated or
    // dropped: re-probe them so inventory stops showing the last good state.
    for (const device of existing) {
      if (!isVenyaDevice(device) || active.has(device.ipAddresses[0])) continue;
      result.noLongerActive.push(device.name);
      await this.probeOnline(environmentId, device.id);
    }

    await this.auditLog.record({
      environmentId,
      actor,
      action: "venya.inventory.sync",
      targetType: "InfraEnvironment",
      targetId: environmentId,
      outcome: "success",
      detail: {
        discovered: result.discovered,
        imported: result.imported,
        enrolled: result.enrolled,
        notOnline: result.notOnline,
        skipped: result.skipped,
        conflicts: result.conflicts,
        failed: result.failed,
        noLongerActive: result.noLongerActive,
      },
    });
    return result;
  }

  private async probeOnline(environmentId: string, deviceId: string): Promise<boolean> {
    try {
      const poll = await this.polling.pollDevice(environmentId, deviceId);
      return poll.onlineState === InfraOnlineState.ONLINE;
    } catch (error) {
      this.logger.warn(`venya device ${deviceId} could not be probed: ${describe(error)}`);
      return false;
    }
  }
}

/** A short, bounded description of a failure for an audit entry or a
 * result — the venya client has already scrubbed token material from
 * its own messages. */
function describe(error: unknown): string {
  return (error instanceof Error ? error.message : "unknown error").slice(0, 300);
}

function isVenyaDevice(device: { managementProtocols: string[] }): boolean {
  return device.managementProtocols.includes(InfraManagementProtocol.VENYA_AGENT);
}

function isEnvironmentVenyaCredential(credential: { protocol: string; deviceId: string | null }): boolean {
  return credential.protocol === InfraManagementProtocol.VENYA_AGENT && credential.deviceId === null;
}

/** A TRACE device mirrors a venya executor when it claims VENYA_AGENT
 * and its address is that executor's id. */
function isVenyaDeviceFor(device: { managementProtocols: string[]; ipAddresses: string[] }, executorId: string): boolean {
  return device.managementProtocols.includes(InfraManagementProtocol.VENYA_AGENT) && device.ipAddresses[0] === executorId;
}
