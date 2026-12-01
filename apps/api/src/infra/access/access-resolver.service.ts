import { BadRequestException, ConflictException, Inject, Injectable, NotFoundException } from "@nestjs/common";
import { InfraManagementProtocol } from "@prisma/client";
import { PrismaService } from "../../prisma/prisma.service";
import { withManagementPort } from "../connectors/apply-management-port";
import { ConnectorRegistryService } from "../connectors/connector-registry.service";
import { HostIdentityMismatchError, type ConnectorCredential, type InfraConnector } from "../connectors/connector.types";
import { CredentialsService } from "../credentials/credentials.service";
import type { AccessBinding } from "./access-binding";
import { digestOf } from "./digest";

export type AccessOperation = "executeCommand" | "performAction";

export type { AccessBinding, AccessProvider } from "./access-binding";

/** A binding plus the live objects needed to act on it. Never serialized. */
export interface ResolvedAccess extends AccessBinding {
  environmentId: string;
  connector: InfraConnector;
  credential: ConnectorCredential;
  metadata?: Record<string, unknown>;
}

type DeviceRow = {
  id: string;
  name: string;
  ipAddresses: string[];
  managementProtocols?: InfraManagementProtocol[] | null;
  managementPort?: number | null;
  providerRef?: unknown;
};

/**
 * The one place that answers "to do X on this device, which protocol,
 * which destination, which credential?".
 *
 * It exists for two reasons. First, so that the answer is computed once
 * and then USED — the caller executes against the object it was handed,
 * so nothing can change between deciding and doing. Second, so that the
 * answer can be written down when an action is proposed and compared
 * when it is approved (`assertUnchanged`).
 *
 * Today the answer is derived from the device's protocols, first address
 * and credential lookup. When access routes become rows of their own
 * (docs/ARCHITECTURE.md, "Access model") this is the method that changes;
 * its callers do not.
 */
@Injectable()
export class AccessResolverService {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(ConnectorRegistryService) private readonly connectorRegistry: ConnectorRegistryService,
    @Inject(CredentialsService) private readonly credentials: CredentialsService,
  ) {}

  async resolveById(environmentId: string, deviceId: string, operation: AccessOperation): Promise<ResolvedAccess> {
    const device = await this.prisma.infraDevice.findFirst({ where: { id: deviceId, environmentId } });
    if (!device) throw new NotFoundException("Device not found");
    return this.resolve(environmentId, device, operation);
  }

  async resolveByName(environmentId: string, deviceName: string, operation: AccessOperation): Promise<ResolvedAccess> {
    const device = await this.prisma.infraDevice.findUnique({ where: { environmentId_name: { environmentId, name: deviceName } } });
    if (!device) throw new NotFoundException(`No device named "${deviceName}" in this environment`);
    return this.resolve(environmentId, device, operation);
  }

  async resolve(environmentId: string, device: DeviceRow, operation: AccessOperation): Promise<ResolvedAccess> {
    const destination = device.ipAddresses[0];
    if (!destination) throw new BadRequestException(`Device "${device.name}" has no IP address recorded`);

    for (const protocol of device.managementProtocols ?? []) {
      const access = await this.tryProtocol(environmentId, device, destination, protocol, operation);
      if (access) return access;
    }

    if (operation === "executeCommand") {
      // What the console always did when nothing the device claims
      // applies: an SSH credential, if one is enrolled.
      const access = await this.tryProtocol(environmentId, device, destination, InfraManagementProtocol.SSH, operation);
      if (access) return access;
      const withheld = await this.explainWithheld(environmentId, device, [...(device.managementProtocols ?? []), InfraManagementProtocol.SSH]);
      if (withheld) throw new BadRequestException(withheld);
      const hasCredential = await this.credentials.getDecryptedForDevice(environmentId, device.id, InfraManagementProtocol.SSH);
      if (!hasCredential) throw new BadRequestException(`No SSH credential enrolled for device "${device.name}"`);
      throw new BadRequestException("SSH connector does not support command execution");
    }
    const withheld = await this.explainWithheld(environmentId, device, device.managementProtocols ?? []);
    if (withheld) throw new BadRequestException(withheld);
    throw new BadRequestException(`No enrolled protocol on "${device.name}" supports performing actions`);
  }

  private async explainWithheld(environmentId: string, device: DeviceRow, protocols: InfraManagementProtocol[]): Promise<string | undefined> {
    for (const protocol of new Set(protocols)) {
      const reason = await this.credentials.explainMissing(environmentId, device.id, protocol);
      if (reason) return `"${device.name}": ${reason}`;
    }
    return undefined;
  }

  /** How an attempt on this access went, for the route's record. */
  async recordContact(access: Pick<ResolvedAccess, "routeId">, error?: unknown): Promise<void> {
    await this.credentials.recordRouteContact(access.routeId ?? undefined, {
      ok: error === undefined,
      reason: error instanceof Error ? error.message : error === undefined ? undefined : "The attempt failed.",
      mismatchFingerprint: error instanceof HostIdentityMismatchError ? error.presentedFingerprint : undefined,
    });
  }

  private async tryProtocol(
    environmentId: string,
    device: DeviceRow,
    destination: string,
    protocol: InfraManagementProtocol,
    operation: AccessOperation,
  ): Promise<ResolvedAccess | undefined> {
    const connector = this.connectorRegistry.get(protocol);
    if (!connector?.[operation]) return undefined;
    const credential = await this.credentials.getDecryptedForDevice(environmentId, device.id, protocol);
    if (!credential?.id) return undefined;

    // Only an action is given the device's metadata, so only an action
    // is bound to it.
    const metadata = operation === "performAction" ? asObject(device.providerRef) : undefined;
    const access: ResolvedAccess = {
      environmentId,
      deviceId: device.id,
      deviceName: device.name,
      protocol,
      provider: protocol === InfraManagementProtocol.VENYA_AGENT ? "VENYA" : "DIRECT",
      destination,
      port: device.managementPort ?? null,
      credentialId: credential.id,
      credentialScope: credential.scope ?? "device",
      routeId: credential.routeId ?? null,
      hostIdentity: credential.hostIdentity ? digestOf(credential.hostIdentity) : null,
      context: metadata ? digestOf(metadata) : null,
      connector,
      credential: withManagementPort(credential, device.managementPort ?? null),
      metadata,
    };
    // The decrypted credential rides on this object for exactly one
    // connector call. Hidden from enumeration so that logging or
    // serializing a resolved access by mistake cannot carry it along.
    Object.defineProperty(access, "credential", { enumerable: false });
    Object.defineProperty(access, "connector", { enumerable: false });
    return access;
  }
}

/** The part of a resolved access that is safe to store and show. */
export function bindingOf(access: AccessBinding): AccessBinding {
  return {
    deviceId: access.deviceId,
    deviceName: access.deviceName,
    protocol: access.protocol,
    provider: access.provider,
    destination: access.destination,
    port: access.port ?? null,
    credentialId: access.credentialId,
    credentialScope: access.credentialScope,
    routeId: access.routeId ?? null,
    hostIdentity: access.hostIdentity ?? null,
    context: access.context ?? null,
  };
}

/** `scheme://destination[:port]` for the audit trail and the run record. */
export function describeDestination(access: AccessBinding): string {
  const scheme = access.provider === "VENYA" ? "venya" : access.protocol.toLowerCase().replace(/_/g, "-");
  return `${scheme}://${access.destination}${access.port ? `:${access.port}` : ""}`;
}

const BOUND_FIELDS: { field: keyof AccessBinding; label: string }[] = [
  { field: "deviceId", label: "the device this name refers to" },
  { field: "protocol", label: "the protocol used to reach it" },
  { field: "provider", label: "how it is reached" },
  { field: "destination", label: "the address the request goes to" },
  { field: "port", label: "the port" },
  { field: "credentialId", label: "the credential that would be presented" },
  { field: "credentialScope", label: "the scope of that credential" },
  { field: "routeId", label: "the access route" },
  { field: "hostIdentity", label: "the identity the host has proved" },
  { field: "context", label: "the device details the action depends on" },
];

/**
 * An approval is for the access that was resolved when the action was
 * proposed. If anything about it differs now, the approval does not
 * cover what would actually happen — refuse, and say what moved (never
 * a credential's contents; ids and addresses only).
 */
export function assertUnchanged(approved: AccessBinding, current: AccessBinding): void {
  const moved = BOUND_FIELDS.filter(({ field }) => (approved[field] ?? null) !== (current[field] ?? null)).map(({ label }) => label);
  if (moved.length === 0) return;
  throw new ConflictException(
    `"${approved.deviceName}" changed after this action was proposed (${moved.join("; ")}). The approval was for the earlier target, so nothing was run — propose the action again.`,
  );
}

/** What the provider that listed a device calls it (see `InfraDevice.providerRef`). */
function asObject(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) && Object.keys(value).length > 0 ? (value as Record<string, unknown>) : undefined;
}
