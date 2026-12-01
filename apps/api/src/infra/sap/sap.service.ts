import { createHash } from "node:crypto";
import { BadRequestException, ConflictException, Inject, Injectable, NotFoundException } from "@nestjs/common";
import { InfraAccessProvider, InfraManagementProtocol, type InfraDevice } from "@prisma/client";
import { PrismaService } from "../../prisma/prisma.service";
import { AuditLogService } from "../audit/audit-log.service";
import { ConnectorRegistryService } from "../connectors/connector-registry.service";
import { CredentialsService } from "../credentials/credentials.service";
import { InfraDevicesService } from "../devices/devices.service";
import { DiscoveryScanService } from "../discovery/discovery-scan.service";
import { DeviceIdentityService } from "../identity/device-identity.service";
import { CATEGORY_LABEL, AUTHENTICATED_SOURCES, type Classification, type ObservationSource } from "../identity/observation";
import { describeHardwareAddress } from "../identity/oui";
import { DevicePollingService } from "../monitoring/device-polling.service";
import { AccessRoutesService } from "../routes/access-routes.service";
import { allDescriptors, descriptorFor, payloadFromAnswer, type AuthMethod, type CapabilityDescriptor } from "./capability-descriptors";
import type { AnswerPromptDto } from "./dto/sap.dto";

/**
 * System Autonomous Prompting — the part of TRACE that takes a device
 * from "something answered on the network" to "TRACE manages it",
 * asking a person only for what is missing, and only then
 * (docs/adr/0007-system-autonomous-prompting.md).
 *
 * Everything here is deterministic. Where a device stands is computed
 * from recorded state — its address, what a port check saw, its access
 * routes (ADR 0006) — so the same question gets the same answer in the
 * browser, the CLI and for an agent, and nothing has to be remembered
 * between steps. No model is consulted: what a device probably is, is
 * read off evidence by rule and labelled as inferred; whether to trust
 * it is never inferred at all.
 *
 * The rules it keeps:
 *  - It never guesses a credential and never tries one a person did not
 *    choose for this device.
 *  - It looks only inside authorized networks, and only at a handful of
 *    well-known management ports.
 *  - A credential is presented only to a host identity someone has
 *    seen: for a direct SSH route with nothing on record, the answer
 *    must carry the identity the person was shown, and that identity is
 *    recorded before anything is presented — so a different machine
 *    answering a moment later gets nothing.
 *  - A credential a host refused is not kept.
 *  - What a person types is encrypted on receipt and appears in no
 *    response, log line or audit entry. An agent can read *that*
 *    something is needed and why; it can answer nothing.
 */

export type SapStage = "discovery" | "capabilities" | "identity" | "enrollment" | "authentication" | "managed";
export type SapStatus = "ready" | "needs-input" | "needs-action" | "blocked";
export type SapActionId = "set-address" | "probe" | "verify" | "open-route";

export interface SapIdentification {
  /** What the device most likely is, in a few words. */
  likely: string;
  /** 0–100, when a classification stands behind it. */
  confidence?: number;
  /** What a person should know before relying on it. */
  caveats?: string[];
  /** `observed`: a real authenticated call confirmed it. `inferred`:
   * read off indirect evidence. `unknown`: nothing to go on. */
  /** `stated`: a person said what it is. That stands above anything TRACE inferred. */
  basis: "observed" | "inferred" | "stated" | "unknown";
  evidence: string[];
}

export interface SapPrompt {
  /** `identity`: look at who answers on a route and accept it — nothing
   * to type, but a decision only a person can make. */
  kind: "credential" | "protocol" | "identity";
  reason: string;
  /** credential prompts */
  protocol?: InfraManagementProtocol;
  protocolLabel?: string;
  routeId?: string;
  endpoint?: string;
  methods?: readonly AuthMethod[];
  /** Credentials already stored that this route could present — offered,
   * never used unless a person assigns one. */
  reuse?: { credentialId: string; label: string; scope: "device" | "environment" }[];
  hostIdentity?: { kind: "ssh-host-key"; recorded: string | null; mustBeSeenFirst: boolean };
  /** protocol prompts */
  protocols?: { protocol: InfraManagementProtocol; label: string; detected: boolean }[];
}

export interface SapStep {
  deviceId: string;
  deviceName: string;
  stage: SapStage;
  status: SapStatus;
  /** One or two sentences: what stands between this device and being managed. */
  summary: string;
  identification: SapIdentification;
  /** What a person can click, when a click is enough. */
  action?: { id: SapActionId; label: string; routeId?: string };
  /** What TRACE needs to be told, when it needs telling. */
  prompt?: SapPrompt;
  /** Things worth knowing that do not stop anything. */
  notes: string[];
}

export type SapFailureKind = "authentication" | "unreachable" | "identity" | "unknown";
export type SapAttempt = { ok: true } | { ok: false; kind: SapFailureKind; reason: string };

interface ProbeEvidence {
  ports: { port: number; open: boolean; protocolHint: InfraManagementProtocol }[];
}

type RouteView = Awaited<ReturnType<AccessRoutesService["listForDevice"]>>[number];

const STATUS_RANK: Record<SapStatus, number> = { blocked: 0, "needs-input": 1, "needs-action": 2, ready: 3 };

/** Ports whose answering makes a management protocol worth offering — a hint to try, confirmed only by a real sign-in. */
const MANAGEMENT_PORT_HINTS: readonly { port: number; protocolHint: InfraManagementProtocol }[] = [
  { port: 22, protocolHint: InfraManagementProtocol.SSH },
  { port: 8006, protocolHint: InfraManagementProtocol.PROXMOX_API },
  { port: 5985, protocolHint: InfraManagementProtocol.WINDOWS_WINRM },
  { port: 5986, protocolHint: InfraManagementProtocol.WINDOWS_WINRM },
];

@Injectable()
export class SapService {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(AccessRoutesService) private readonly routes: AccessRoutesService,
    @Inject(ConnectorRegistryService) private readonly connectorRegistry: ConnectorRegistryService,
    @Inject(CredentialsService) private readonly credentials: CredentialsService,
    @Inject(DevicePollingService) private readonly polling: DevicePollingService,
    @Inject(DiscoveryScanService) private readonly discoveryScan: DiscoveryScanService,
    @Inject(InfraDevicesService) private readonly devices: InfraDevicesService,
    @Inject(AuditLogService) private readonly auditLog: AuditLogService,
    @Inject(DeviceIdentityService) private readonly identity: DeviceIdentityService,
  ) {}

  /** The one next step for a device. Reads state; contacts nothing. */
  async next(environmentId: string, deviceId: string): Promise<SapStep> {
    return this.stepFor(environmentId, await this.requireDevice(environmentId, deviceId));
  }

  /** Every device in the environment that needs something, most
   * pressing first — what `trace pending` lists. */
  async pending(environmentId: string): Promise<{ total: number; ready: number; pending: SapStep[] }> {
    const devices = await this.prisma.infraDevice.findMany({ where: { environmentId, enrollmentStatus: { not: "DISABLED" } }, orderBy: { name: "asc" }, take: 500 });
    const steps: SapStep[] = [];
    for (const device of devices) steps.push(await this.stepFor(environmentId, device));
    const pending = steps.filter((step) => step.status !== "ready").sort((a, b) => STATUS_RANK[a.status] - STATUS_RANK[b.status] || a.deviceName.localeCompare(b.deviceName));
    return { total: devices.length, ready: devices.length - pending.length, pending };
  }

  /**
   * Looks at how a device can be managed: knocks on the few management
   * ports TRACE knows, inside an authorized network only. What answers
   * is kept as evidence, and protocols TRACE has a connector for become
   * candidates — a hint to try, confirmed only by a real sign-in.
   */
  async probe(environmentId: string, deviceId: string, actor: string): Promise<SapStep> {
    const device = await this.requireDevice(environmentId, deviceId);
    const address = device.ipAddresses[0];
    if (!address) throw new BadRequestException(`${device.name} has no address to look at`);
    await this.discoveryScan.assertAuthorizedTarget(address);

    // One look from outside serves both questions: what is it (kept as evidence, classified),
    // and how might it be managed (which management ports answered).
    const seen = await this.identity.identify(environmentId, device.id, actor);
    const answering = new Set(seen.evidence.filter((row) => row.source === "port" && row.kind === "open").map((row) => Number(row.value)));
    const ports = MANAGEMENT_PORT_HINTS.map(({ port, protocolHint }) => ({ port, protocolHint, open: answering.has(port) }));
    const detected = [...new Set(ports.filter((port) => port.open && this.isUsable(port.protocolHint)).map((port) => port.protocolHint))];
    const added = detected.filter((protocol) => !device.managementProtocols.includes(protocol));

    const evidence: ProbeEvidence = { ports: ports.map(({ port, open, protocolHint }) => ({ port, open, protocolHint })) };
    await this.prisma.infraDevice.update({ where: { id: device.id }, data: { probeEvidence: evidence as object, probedAt: new Date() } });
    if (added.length > 0) {
      const kept = device.managementProtocols.filter((protocol) => protocol !== InfraManagementProtocol.NONE);
      await this.devices.update(environmentId, device.id, actor, { managementProtocols: [...kept, ...added] });
    }
    await this.auditLog.record({
      environmentId,
      actor,
      action: "sap.probe",
      targetType: "InfraDevice",
      targetId: device.id,
      outcome: "success",
      detail: { address, answered: ports.filter((port) => port.open).map((port) => port.port), candidatesAdded: added },
    });
    return this.next(environmentId, deviceId);
  }

  identityOf(environmentId: string, deviceId: string) {
    return this.identity.view(environmentId, deviceId);
  }

  /** Looks at the device again from outside (authorized networks only),
   * and asks it about itself where TRACE holds a working route. */
  async refreshIdentity(environmentId: string, deviceId: string, actor: string) {
    const device = await this.requireDevice(environmentId, deviceId);
    const address = device.ipAddresses[0];
    if (address) {
      await this.discoveryScan.assertAuthorizedTarget(address);
      await this.identity.identify(environmentId, deviceId, actor);
    }
    const { read, view } = await this.identity.readFacts(environmentId, deviceId, actor);
    if (read) await this.identity.learnNeighbors(environmentId, deviceId, actor);
    return view;
  }

  /** A person says how the device is managed, where a port check
   * cannot tell (SNMP) or found nothing. */
  async chooseProtocol(environmentId: string, deviceId: string, actor: string, protocol: InfraManagementProtocol): Promise<SapStep> {
    const device = await this.requireDevice(environmentId, deviceId);
    const descriptor = descriptorFor(protocol);
    if (!descriptor || !this.isUsable(protocol)) throw new BadRequestException(`TRACE cannot manage devices over ${protocol} yet`);
    if (descriptor.enrollment !== "credential") throw new BadRequestException(descriptor.providerNote ?? `${descriptor.label} is not chosen per device`);
    if (!device.managementProtocols.includes(protocol)) {
      const kept = device.managementProtocols.filter((existing) => existing !== InfraManagementProtocol.NONE);
      await this.devices.update(environmentId, device.id, actor, { managementProtocols: [...kept, protocol] });
    }
    return this.next(environmentId, deviceId);
  }

  /**
   * What the host at a route's address proves itself to be right now —
   * shown to a person before they hand over a credential. Nothing is
   * presented to the host and nothing is recorded.
   */
  async presentedIdentity(environmentId: string, deviceId: string, protocol: InfraManagementProtocol) {
    const device = await this.requireDevice(environmentId, deviceId);
    const descriptor = descriptorFor(protocol);
    const connector = this.connectorRegistry.get(protocol);
    const route = device.managementProtocols.includes(protocol) ? await this.routes.routeFor(environmentId, deviceId, protocol) : undefined;
    if (!route || !descriptor) throw new NotFoundException(`${device.name} has no ${protocol} route`);
    if (descriptor.hostIdentity !== "ssh-host-key" || route.provider !== InfraAccessProvider.DIRECT || !connector?.probeIdentity) {
      throw new BadRequestException(`${descriptor.label} hosts do not present an identity TRACE can show before signing in`);
    }
    const port = route.port ?? descriptor.defaultPort;
    const presented = await connector.probeIdentity(route.endpoint, port);
    const recorded = route.hostKeyFingerprint;
    return {
      kind: presented.kind,
      endpoint: `${route.endpoint}:${port}`,
      presented: presented.fingerprint,
      ...describeHostKey(presented.fingerprint),
      recorded,
      matchesRecorded: recorded ? recorded === presented.fingerprint : null,
    };
  }

  /**
   * A person's answer to a credential prompt: store it for this device,
   * prove it works, and say what happened. Refused unless TRACE is
   * actually asking — it is not a second way to overwrite a credential.
   */
  async answer(environmentId: string, deviceId: string, actor: string, dto: AnswerPromptDto): Promise<{ attempt: SapAttempt; step: SapStep }> {
    const device = await this.requireDevice(environmentId, deviceId);
    const step = await this.stepFor(environmentId, device);
    const descriptor = descriptorFor(dto.protocol);
    if (step.prompt?.kind !== "credential" || step.prompt.protocol !== dto.protocol || !descriptor) {
      throw new ConflictException(`TRACE is not asking for a ${descriptor?.label ?? dto.protocol} credential for ${device.name} right now. ${step.summary}`);
    }
    const payload = payloadFromAnswer(descriptor, dto.method, dto.values);

    const route = await this.routes.routeFor(environmentId, deviceId, dto.protocol);
    if (!route) throw new NotFoundException(`${device.name} has no ${descriptor.label} route`);
    if (step.prompt.hostIdentity) await this.bindToSeenIdentity(route.id, route.hostKeyFingerprint, dto.hostIdentity, step.prompt.endpoint ?? route.endpoint, actor);

    const label = dto.label?.trim() || `${device.name} — ${descriptor.label}`;
    const credential = await this.credentials.create(environmentId, { label, protocol: dto.protocol, deviceId, payload });
    await this.auditLog.record({
      environmentId,
      actor,
      action: "sap.credential-enrolled",
      targetType: "InfraCredential",
      targetId: credential.id,
      outcome: "success",
      detail: { deviceId, protocol: dto.protocol, method: dto.method, label },
    });

    const attempt = await this.attempt(environmentId, device, dto.protocol, actor);
    if (!attempt.ok && attempt.kind === "authentication") {
      // The host said no to it. Keeping it would leave a known-wrong
      // secret stored and make the next try a duplicate.
      await this.credentials.remove(environmentId, credential.id);
      await this.auditLog.record({
        environmentId,
        actor,
        action: "sap.credential-discarded",
        targetType: "InfraCredential",
        targetId: credential.id,
        outcome: "denied",
        detail: { deviceId, protocol: dto.protocol, reason: "refused by the host" },
      });
    }
    return { attempt, step: await this.next(environmentId, deviceId) };
  }

  /** Uses the route that stands between the device and being managed,
   * once, and records how it went. */
  async verify(environmentId: string, deviceId: string, actor: string): Promise<{ attempt: SapAttempt; step: SapStep }> {
    const device = await this.requireDevice(environmentId, deviceId);
    const routes = await this.usableRoutes(environmentId, device);
    const target = routes.find((route) => route.state !== "ready") ?? routes[0];
    if (!target) throw new BadRequestException(`${device.name} has no route to check yet`);
    const attempt = await this.attempt(environmentId, device, target.protocol, actor);
    return { attempt, step: await this.next(environmentId, deviceId) };
  }

  // ---------------------------------------------------------------

  private async requireDevice(environmentId: string, deviceId: string): Promise<InfraDevice> {
    const device = await this.prisma.infraDevice.findFirst({ where: { id: deviceId, environmentId } });
    if (!device) throw new NotFoundException("Device not found");
    return device;
  }

  private isUsable(protocol: InfraManagementProtocol): boolean {
    return Boolean(this.connectorRegistry.get(protocol) && descriptorFor(protocol));
  }

  private async usableRoutes(environmentId: string, device: InfraDevice): Promise<RouteView[]> {
    const order = device.managementProtocols.filter((protocol) => this.isUsable(protocol));
    const routes = await this.routes.listForDevice(environmentId, device.id);
    return routes.filter((route) => order.includes(route.protocol)).sort((a, b) => order.indexOf(a.protocol) - order.indexOf(b.protocol));
  }

  /** The credential goes only to an identity a person has seen. */
  private async bindToSeenIdentity(routeId: string, recorded: string | null, seen: string | undefined, endpoint: string, actor: string): Promise<void> {
    if (recorded) {
      if (seen && seen !== recorded) throw new ConflictException(`That is not the identity TRACE has on record for ${endpoint}. Look at what it presents again before sending anything.`);
      return;
    }
    if (!seen) {
      throw new BadRequestException(`Look at what ${endpoint} presents before sending it a credential — TRACE presents one only to an identity someone has seen.`);
    }
    if (!(await this.routes.acceptSeenIdentity(routeId, seen, actor))) {
      // Something else made first contact in the meantime.
      const now = await this.prisma.infraAccessRoute.findUnique({ where: { id: routeId }, select: { hostKeyFingerprint: true } });
      if (now?.hostKeyFingerprint !== seen) throw new ConflictException(`${endpoint} was contacted in the meantime and a different identity is on record. Look at what it presents again.`);
    }
  }

  private async attempt(environmentId: string, device: InfraDevice, protocol: InfraManagementProtocol, actor: string): Promise<SapAttempt> {
    let detail: string | undefined;
    try {
      const poll = await this.polling.pollDevice(environmentId, device.id, protocol);
      if (poll.onlineState === "ONLINE") {
        await this.devices.markEnrolled(environmentId, device.id, actor);
        // Signed in: ask the device what it is. What it says outranks anything inferred from outside.
        await this.identity.readFacts(environmentId, device.id, actor);
        // And what it has seen of its neighbours: hardware addresses TRACE cannot see for itself from inside a container.
        await this.identity.learnNeighbors(environmentId, device.id, actor);
        return { ok: true };
      }
      detail = poll.detail;
    } catch (error) {
      detail = error instanceof Error ? error.message : String(error);
    }
    const route = (await this.routes.listForDevice(environmentId, device.id)).find((candidate) => candidate.protocol === protocol);
    if (route?.state === "identity-changed") {
      return { ok: false, kind: "identity", reason: "The host answered with a different identity than the one on record. TRACE refused it and presented nothing." };
    }
    return { ok: false, kind: classifyFailure(detail), reason: detail ?? "The device did not answer" };
  }

  private async stepFor(environmentId: string, device: InfraDevice): Promise<SapStep> {
    const base = { deviceId: device.id, deviceName: device.name, identification: identificationOf(device), notes: [] as string[] };
    const address = device.ipAddresses[0];
    if (!address) {
      return { ...base, stage: "discovery", status: "needs-input", summary: `TRACE has no address for ${device.name}. Give it one and TRACE can work out how to reach it.`, action: { id: "set-address", label: "Add an address" } };
    }

    const usable = device.managementProtocols.filter((protocol) => this.isUsable(protocol));
    if (usable.length === 0) return { ...base, ...this.capabilityStep(device, address) };

    const routes = await this.usableRoutes(environmentId, device);
    const ready = routes.find((route) => route.state === "ready");
    if (ready) {
      const label = descriptorFor(ready.protocol)?.label ?? ready.protocol;
      if (ready.hostIdentity === "trusted-on-first-use") base.notes.push(`The identity of ${endpointOf(ready)} was recorded on first contact, before acceptance was required, and has not been checked against the host itself.`);
      if (ready.hostIdentity === "accepted") base.notes.push(`The identity of ${endpointOf(ready)} was accepted by a person but has not been checked against the host itself.`);
      for (const other of routes) if (other !== ready && other.state !== "untested") base.notes.push(`${descriptorFor(other.protocol)?.label ?? other.protocol} route: ${other.state.replace(/-/g, " ")}.`);
      if (device.enrollmentStatus !== "ENROLLED") {
        return { ...base, stage: "authentication", status: "needs-action", summary: `TRACE has reached ${device.name} over ${label} but is not monitoring it yet. Check it once to start.`, action: { id: "verify", label: "Check and start monitoring", routeId: ready.id } };
      }
      return { ...base, stage: "managed", status: "ready", summary: `TRACE manages ${device.name} over ${label} (${endpointOf(ready)}).` };
    }

    const route = routes[0];
    const descriptor = route ? descriptorFor(route.protocol) : undefined;
    if (!route || !descriptor) return { ...base, stage: "capabilities", status: "blocked", summary: `TRACE could not work out a route to ${device.name}.` };
    const where = endpointOf(route);

    switch (route.state) {
      case "identity-changed":
        return {
          ...base,
          stage: "identity",
          status: "blocked",
          summary: `${where} answered with a different identity than the one TRACE recorded for ${device.name}. TRACE refused it and presented nothing. Compare the two keys before doing anything else.`,
          action: { id: "open-route", label: "Compare the identities", routeId: route.id },
        };
      case "trust-expired":
        return { ...base, stage: "enrollment", status: "needs-action", summary: `Trust in the ${descriptor.label} route to ${device.name} has expired. Nothing is presented until someone renews it.`, action: { id: "open-route", label: "Review and renew", routeId: route.id } };
      case "credential-withheld": {
        const reason = (await this.routes.explainWithheld(environmentId, device.id, route.protocol)) ?? `TRACE stopped presenting a shared credential to ${where} because the address changed before the host was ever identified.`;
        return { ...base, stage: "enrollment", status: "needs-input", summary: reason, prompt: await this.credentialPrompt(environmentId, device, route, descriptor, reason) };
      }
      case "needs-identity": {
        const reason = `TRACE holds a credential for ${device.name}, but nobody has accepted the identity of the host at ${where}. Look at what answers there and accept it — until then nothing is presented.`;
        return {
          ...base,
          stage: "identity",
          status: "needs-input",
          summary: reason,
          prompt: { kind: "identity", reason, protocol: route.protocol, protocolLabel: descriptor.label, routeId: route.id, endpoint: where, hostIdentity: { kind: "ssh-host-key", recorded: null, mustBeSeenFirst: true } },
        };
      }
      case "needs-credential": {
        if (descriptor.enrollment === "provider") {
          return { ...base, stage: "enrollment", status: "blocked", summary: descriptor.providerNote ?? `${descriptor.label} is not connected.` };
        }
        const refused = route.lastContactOk === false && classifyFailure(route.lastFailureReason ?? undefined) === "authentication";
        const reason = refused
          ? `${where} refused the last credential tried. Enter one it accepts.`
          : `TRACE can see ${device.name} at ${where} but has nothing to sign in with over ${descriptor.label}.`;
        return { ...base, stage: "enrollment", status: "needs-input", summary: reason, prompt: await this.credentialPrompt(environmentId, device, route, descriptor, reason) };
      }
      case "failing": {
        const why = route.lastFailureReason ?? "the device did not answer";
        if (classifyFailure(why) === "authentication" && descriptor.enrollment === "credential") {
          const reason = `${where} refused the credential "${route.credential?.label ?? "on this route"}". Enter one it accepts.`;
          return { ...base, stage: "authentication", status: "needs-input", summary: reason, prompt: await this.credentialPrompt(environmentId, device, route, descriptor, reason) };
        }
        return { ...base, stage: "authentication", status: "blocked", summary: `TRACE could not reach ${device.name} over ${descriptor.label}: ${why}`, action: { id: "verify", label: "Try again", routeId: route.id } };
      }
      default:
        return { ...base, stage: "authentication", status: "needs-action", summary: `TRACE has a credential for ${device.name} but has not used it yet. Check it once to confirm it works.`, action: { id: "verify", label: "Check the connection", routeId: route.id } };
    }
  }

  private capabilityStep(device: InfraDevice, address: string): Pick<SapStep, "stage" | "status" | "summary" | "action" | "prompt"> {
    const checked = [...new Set(allDescriptors().flatMap((descriptor) => descriptor.detectedBy))];
    if (!device.probedAt) {
      return {
        stage: "capabilities",
        status: "needs-action",
        summary: `TRACE has not looked at how ${device.name} can be managed. Looking knocks on a few management ports at ${address} — nothing is sent and no sign-in is attempted.`,
        action: { id: "probe", label: "Look at this device" },
      };
    }
    const answered = readEvidence(device.probeEvidence).ports.filter((port) => port.open);
    const unsupported = answered.filter((port) => !this.isUsable(port.protocolHint));
    const reason =
      unsupported.length > 0
        ? `Port ${unsupported.map((port) => port.port).join(", ")} answers at ${address}, which points to ${unsupported[0].protocolHint.replace(/_/g, " ").toLowerCase()} — TRACE has no connector for that yet. If the device can also be managed another way, choose it.`
        : `Nothing answered on the management ports TRACE checks (${checked.join(", ")}) at ${address}. Choose how ${device.name} is managed — SNMP cannot be seen by a port check — or check that it is switched on.`;
    return {
      stage: "capabilities",
      status: "needs-input",
      summary: reason,
      action: { id: "probe", label: "Look again" },
      prompt: {
        kind: "protocol",
        reason,
        protocols: allDescriptors()
          .filter((descriptor) => descriptor.enrollment === "credential" && this.isUsable(descriptor.protocol))
          .map((descriptor) => ({ protocol: descriptor.protocol, label: descriptor.label, detected: answered.some((port) => descriptor.detectedBy.includes(port.port)) })),
      },
    };
  }

  private async credentialPrompt(environmentId: string, device: InfraDevice, route: RouteView, descriptor: CapabilityDescriptor, reason: string): Promise<SapPrompt> {
    const stored = await this.prisma.infraCredential.findMany({
      where: { environmentId, protocol: route.protocol, OR: [{ deviceId: device.id }, { deviceId: null }] },
      orderBy: { createdAt: "desc" },
      select: { id: true, label: true, deviceId: true },
    });
    const direct = route.provider === InfraAccessProvider.DIRECT;
    return {
      kind: "credential",
      reason,
      protocol: route.protocol,
      protocolLabel: descriptor.label,
      routeId: route.id,
      endpoint: endpointOf(route),
      methods: descriptor.authMethods,
      reuse: stored.filter((credential) => credential.id !== route.credential?.id).map((credential) => ({ credentialId: credential.id, label: credential.label, scope: credential.deviceId ? ("device" as const) : ("environment" as const) })),
      hostIdentity: descriptor.hostIdentity === "ssh-host-key" && direct ? { kind: "ssh-host-key", recorded: route.hostKeyFingerprint, mustBeSeenFirst: !route.hostKeyFingerprint } : undefined,
    };
  }
}

function endpointOf(route: { endpoint: string; port: number | null; protocol: InfraManagementProtocol }): string {
  const port = route.port ?? descriptorFor(route.protocol)?.defaultPort;
  return port ? `${route.endpoint}:${port}` : route.endpoint;
}

function readEvidence(value: unknown): ProbeEvidence {
  const ports = (value as { ports?: unknown } | null)?.ports;
  if (!Array.isArray(ports)) return { ports: [] };
  return { ports: ports.filter((port): port is ProbeEvidence["ports"][number] => typeof port?.port === "number" && typeof port?.open === "boolean" && typeof port?.protocolHint === "string") };
}

/**
 * What a device most likely is, by rule, from what has actually been
 * seen. Each conclusion carries the evidence it rests on, and is marked
 * `inferred` unless a real authenticated call has confirmed the device
 * — an open port is a hint, a vendor prefix is a hint, and neither is
 * ever presented as more.
 */
export function identify(device: Pick<InfraDevice, "category" | "manufacturer" | "macAddresses" | "discoverySource" | "enrollmentStatus" | "managementProtocols" | "probeEvidence" | "probedAt" | "operatingSystem">): SapIdentification {
  const evidence: string[] = [];
  const answered = readEvidence(device.probeEvidence).ports.filter((port) => port.open).map((port) => port.port);
  const vendor = device.manufacturer ?? device.macAddresses.map((mac) => describeHardwareAddress(mac)?.vendor).find(Boolean);
  const category = device.category.replace(/_/g, " ").toLowerCase();

  if (device.discoverySource?.startsWith("discovery:proxmox")) evidence.push("Listed by its Proxmox host as a guest");
  if (device.discoverySource === "venya-sync") evidence.push("Reported by venya as an executor");
  if (answered.length > 0) evidence.push(`Answers on port ${answered.join(", ")}`);
  else if (device.probedAt) evidence.push("Answered on none of the management ports TRACE checks");
  if (vendor) evidence.push(device.manufacturer ? `Manufacturer recorded as ${vendor}` : `Hardware address belongs to ${vendor}`);
  if (device.operatingSystem) evidence.push(`Reports ${device.operatingSystem}`);

  if (device.enrollmentStatus === "ENROLLED") {
    const over = device.managementProtocols.map((protocol) => descriptorFor(protocol)?.label).filter(Boolean)[0];
    return { likely: `${capitalize(category)}${over ? `, managed over ${over}` : ""}`, basis: "observed", evidence: ["TRACE has signed in to it", ...evidence] };
  }
  if (answered.includes(8006)) return { likely: "Proxmox VE host", basis: "inferred", evidence };
  if (answered.includes(5985) || answered.includes(5986)) return { likely: "Windows machine", basis: "inferred", evidence };
  if (answered.includes(22)) return { likely: `${vendor ? `${vendor} device` : "Machine"} that accepts SSH`, basis: "inferred", evidence };
  if (vendor) return { likely: `${vendor} device`, basis: "inferred", evidence };
  if (evidence.length > 0) return { likely: capitalize(category), basis: "inferred", evidence };
  return { likely: "Unknown — nothing has been observed yet", basis: "unknown", evidence };
}

function capitalize(value: string): string {
  return value.charAt(0).toUpperCase() + value.slice(1);
}

/** Why a contact failed, read off the connector's own words. A
 * heuristic for telling a person what to do next — never used to
 * decide what is trusted. */
export function classifyFailure(detail: string | undefined): SapFailureKind {
  if (!detail) return "unknown";
  const text = detail.toLowerCase();
  if (text.includes("host key") || text.includes("identity")) return "identity";
  if (/authentication|auth fail|permission denied|invalid (credential|token|user)|\b401\b|\b403\b|unknown ?user ?name|wrong ?digest|not authorized/.test(text)) return "authentication";
  if (/econnrefused|etimedout|ehostunreach|enetunreach|enotfound|unreachable|timed out|timeout|no route/.test(text)) return "unreachable";
  return "unknown";
}

/** The two forms people compare a host key in: the type, and the
 * SHA-256 fingerprint as `ssh-keygen -lf` prints it. */
export function describeHostKey(publicKeyBase64: string): { keyType: string | null; sha256: string } {
  const blob = Buffer.from(publicKeyBase64, "base64");
  const sha256 = `SHA256:${createHash("sha256").update(blob).digest("base64").replace(/=+$/, "")}`;
  const length = blob.length >= 4 ? blob.readUInt32BE(0) : 0;
  const keyType = length > 0 && length <= 64 && blob.length >= 4 + length ? blob.subarray(4, 4 + length).toString("ascii") : null;
  return { keyType: keyType && /^[\w@.-]+$/.test(keyType) ? keyType : null, sha256 };
}

/** The identification a step shows: the stored classification when the
 * device has been looked at, else what little the device record says. */
export function identificationOf(device: Parameters<typeof identify>[0] & { classification?: unknown; confirmedFields?: string[] }): SapIdentification {
  const classification = device.classification as Classification | null | undefined;
  // A person's word comes first, here as everywhere else it is shown.
  if (device.confirmedFields?.includes("category")) {
    const reasons = Array.isArray(classification?.reasons) ? classification.reasons.slice(0, 6).map((reason) => `${reason.claim} — ${reason.because}`) : [];
    return { likely: CATEGORY_LABEL[device.category] ?? capitalize(device.category), basis: "stated", evidence: ["A person set what kind of device this is", ...reasons] };
  }
  if (!classification || !Array.isArray(classification.reasons)) return identify(device);
  const enrolled = device.enrollmentStatus === "ENROLLED";
  const evidence = classification.reasons.slice(0, 6).map((reason) => `${reason.claim} — ${reason.because}`);
  const basis: SapIdentification["basis"] = classification.category === "UNKNOWN" ? "unknown" : enrolled ? "observed" : "inferred";
  return { likely: classification.label, basis, confidence: classification.confidence, evidence: enrolled ? ["TRACE has signed in to it", ...evidence] : evidence, caveats: classification.caveats };
}

/** Sources whose word is the device's own, said after a sign-in (re-exported for callers that explain an identification). */
export function isAuthenticatedSource(source: string): boolean {
  return AUTHENTICATED_SOURCES.has(source as ObservationSource);
}
