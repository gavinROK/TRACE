import { BadRequestException, ForbiddenException, Inject, Injectable, Logger } from "@nestjs/common";
import { InfraDeviceCategory, InfraManagementProtocol } from "@prisma/client";
import { PrismaService } from "../../prisma/prisma.service";
import { AuditLogService } from "../audit/audit-log.service";
import { InfraDevicesService } from "../devices/devices.service";
import { DeviceIdentityService, shortName, type IdentityMatch } from "../identity/device-identity.service";
import type { Classification, Observation } from "../identity/observation";
import { describeHardwareAddress } from "../identity/oui";
import { ImportCandidateDto } from "./dto/import-candidate.dto";
import { cidrSize, isCidrWithin, isIpWithinCidr, isValidCidr, NetworkDiscoveryService } from "./network-discovery.service";

/** A TCP port worth probing, and the protocol it's a *hint* toward —
 * never a confirmed capability (see `probeManagementPorts`). Kept to a
 * small, deliberately curated list rather than every port a connector
 * might ever use, so this stays a cheap, honest hint instead of
 * something that looks like a real port scanner. */
const CANDIDATE_MANAGEMENT_PORTS: ReadonlyArray<{ port: number; protocolHint: InfraManagementProtocol }> = [
  { port: 22, protocolHint: InfraManagementProtocol.SSH },
  { port: 8006, protocolHint: InfraManagementProtocol.PROXMOX_API },
  { port: 5985, protocolHint: InfraManagementProtocol.WINDOWS_WINRM },
  { port: 5986, protocolHint: InfraManagementProtocol.WINDOWS_WINRM },
];

export interface PortProbeResult {
  port: number;
  open: boolean;
  protocolHint: InfraManagementProtocol;
}

export interface DetectedLocalNetwork {
  interfaceName?: string;
  localAddress?: string;
  /** The range a scan is proposed for: the first authorized scope. */
  subnetCidr: string | null;
  gateway?: string;
  /** Every range TRACE is allowed to look at, and where that
   * permission comes from: the operator's configuration, or — when
   * nothing is configured — the network TRACE's own machine is on. */
  scopes: string[];
  scopeSource: DiscoveryScopeSource;
}

export type DiscoveryScopeSource = "configured" | "local-interface" | "none";

/** The largest range one scan may cover (a /22). Discovery is meant to
 * look at a network someone manages, not to sweep address space. */
export const MAX_SCAN_ADDRESSES = 1024;

export interface DiscoveryCandidate {
  ip: string;
  mac?: string;
  /** Set when TRACE did not see the hardware address itself: the enrolled device that did. */
  macSeenBy?: string;
  vendorGuess?: string;
  isGateway: boolean;
  alreadyKnown: boolean;
  existingDeviceId?: string;
  existingDeviceName?: string;
  suggestedName: string;
  suggestedCategory: InfraDeviceCategory;
  /** What TRACE concluded it is, with how sure it is and why. */
  identity?: Classification;
  /** Set when this is a device TRACE already has, seen at an address it
   * did not have for it — recognized by something other than the address. */
  recognized?: IdentityMatch;
}

/** How many hosts are looked at at once while identifying a scan's results. */
const IDENTIFY_CONCURRENCY = 8;

export interface NetworkScanResult extends DetectedLocalNetwork {
  scannedAt: Date;
  usedNmap: boolean;
  /** How hosts that are not in the neighbour table were found: nmap's
   * ping sweep where it is installed, otherwise TRACE's own TCP check. */
  sweep: "nmap" | "tcp";
  candidates: DiscoveryCandidate[];
}

/**
 * Orchestrates the "Discover My Network" workflow (PRODUCT_SPEC.md
 * section 3): combines the raw OS probes in `network-discovery.service`
 * with existing-inventory matching and a best-effort vendor guess, but
 * never writes anything to the database on its own — a scan is read-only
 * by design. `importCandidate` is the one method that mutates inventory,
 * and only for a candidate the operator explicitly chose to import.
 */
@Injectable()
export class DiscoveryScanService {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(NetworkDiscoveryService) private readonly networkDiscovery: NetworkDiscoveryService,
    @Inject(InfraDevicesService) private readonly devicesService: InfraDevicesService,
    @Inject(AuditLogService) private readonly auditLog: AuditLogService,
    @Inject(DeviceIdentityService) private readonly identity: DeviceIdentityService,
  ) {}

  private readonly logger = new Logger(DiscoveryScanService.name);

  /**
   * The networks TRACE may look at. Two cases, never mixed:
   *  - `TRACE_DISCOVERY_SCOPES` is set (a comma-separated list of
   *    CIDR ranges; empty means none): exactly those, nothing else.
   *    This is how a deployment says what it is for — inside a
   *    container the "local network" is the container platform's own
   *    bridge, which is neither what an operator means nor something
   *    TRACE should go looking around in.
   *  - not set at all: the network TRACE's own machine is on, as
   *    before (running it on a laptop on the LAN it manages).
   * A malformed entry authorizes nothing and is reported, never
   * widened or guessed at.
   */
  authorizedScopes(): { scopes: string[]; source: DiscoveryScopeSource } {
    const configured = process.env.TRACE_DISCOVERY_SCOPES;
    if (configured !== undefined) {
      const scopes: string[] = [];
      for (const entry of configured.split(",").map((value) => value.trim()).filter(Boolean)) {
        if (isValidCidr(entry)) scopes.push(entry);
        else this.logger.warn(`TRACE_DISCOVERY_SCOPES: "${entry}" is not an IPv4 CIDR range — ignored, it authorizes nothing`);
      }
      return { scopes, source: scopes.length > 0 ? "configured" : "none" };
    }
    const active = this.networkDiscovery.listLocalInterfaces().find((i) => i.family === "IPv4" && !i.internal);
    return active?.cidr ? { scopes: [active.cidr], source: "local-interface" } : { scopes: [], source: "none" };
  }

  async detectLocalNetwork(): Promise<DetectedLocalNetwork> {
    const interfaces = this.networkDiscovery.listLocalInterfaces();
    const active = interfaces.find((i) => i.family === "IPv4" && !i.internal);
    const gateway = await this.networkDiscovery.getDefaultGateway();
    const { scopes, source } = this.authorizedScopes();
    return {
      interfaceName: active?.name,
      localAddress: active?.address,
      subnetCidr: scopes[0] ?? null,
      gateway,
      scopes,
      scopeSource: source,
    };
  }

  /** Refuses a range that is not wholly inside an authorized scope, or
   * that is larger than one scan may cover. */
  assertAuthorizedRange(cidr: string): void {
    if (!isValidCidr(cidr)) throw new BadRequestException(`"${cidr}" is not a valid IPv4 CIDR range (e.g. 192.168.1.0/24)`);
    const { scopes } = this.authorizedScopes();
    if (!scopes.some((scope) => isCidrWithin(cidr, scope))) {
      throw new ForbiddenException(`${cidr} is not inside a network TRACE is authorized to look at (${describeScopes(scopes)}).`);
    }
    if (cidrSize(cidr) > MAX_SCAN_ADDRESSES) {
      throw new BadRequestException(`${cidr} covers ${cidrSize(cidr)} addresses; one scan covers at most ${MAX_SCAN_ADDRESSES} (a /22). Scan it a part at a time.`);
    }
  }

  /** Authorization for *which* subnet to scan happens one layer up, in
   * the controller/frontend ("display the proposed discovery scope...
   * allow me to select the network" — the operator always sees and
   * confirms `cidr` before this runs). This method never picks a target
   * on its own beyond what it's told to scan. */
  async scanSubnet(environmentId: string, cidr?: string, actor = "system:discovery"): Promise<NetworkScanResult> {
    const local = await this.detectLocalNetwork();
    const effectiveCidr = cidr ?? local.subnetCidr;
    if (!effectiveCidr) {
      throw new BadRequestException(
        local.scopeSource === "none" && process.env.TRACE_DISCOVERY_SCOPES !== undefined
          ? "No network is authorized for discovery. Set TRACE_DISCOVERY_SCOPES to the ranges TRACE may look at (e.g. 192.168.0.0/24) and restart."
          : "Could not determine a local subnet automatically — pass one explicitly (e.g. 192.168.0.0/24).",
      );
    }
    // The caller chooses *which part* of an authorized network to look
    // at, never whether a network is authorized: that is not something
    // a request body — a person's or an agent's — can grant itself.
    this.assertAuthorizedRange(effectiveCidr);

    const existingDevicesPromise = this.prisma.infraDevice.findMany({
      where: { environmentId },
      select: { id: true, name: true, ipAddresses: true },
    });

    // Run the nmap ping sweep *before* reading the ARP table, not after
    // — resolving each host's ARP entry is a side effect of nmap's own
    // probe traffic, so capturing ARP first (this method's original
    // order) missed MACs for anything whose cache entry had already
    // expired (observed live: a real scan against a populated LAN
    // returned zero MACs at all until this was reordered).
    let nmapHosts: string[] = [];
    let usedNmap = false;
    try {
      nmapHosts = await this.networkDiscovery.runNmapPingSweep(effectiveCidr);
      usedNmap = true;
    } catch {
      // nmap is optional. Without it, ask each address directly over
      // TCP — needs no tool and no privilege, and works from inside a
      // container, where there is no neighbour table to read either.
      nmapHosts = await this.networkDiscovery.tcpSweep(effectiveCidr);
    }

    const [arpNeighbors, existingDevices] = await Promise.all([this.networkDiscovery.listArpNeighbors(), existingDevicesPromise]);

    const macByIp = new Map<string, string | undefined>();
    // The neighbour table knows about every network this machine
    // touches; only what lies in the range being scanned belongs here.
    for (const neighbor of arpNeighbors) if (isIpWithinCidr(neighbor.ip, effectiveCidr)) macByIp.set(neighbor.ip, neighbor.mac);
    for (const ip of nmapHosts) if (!macByIp.has(ip)) macByIp.set(ip, undefined);

    // Hardware addresses this machine could not see for itself — from inside a container there is no
    // neighbour table to read. The devices TRACE already signs in to are on the network: they are asked
    // what they have seen. Nothing TRACE itself is allowed to do widens for it.
    const seenBy = new Map<string, string>();
    if ([...macByIp.values()].some((mac) => !mac)) {
      const neighbors = await this.identity.neighborsSeenByEnrolled(environmentId, actor);
      for (const [ip, mac] of macByIp) {
        const neighbor = mac ? undefined : neighbors.get(ip);
        if (!neighbor) continue;
        macByIp.set(ip, neighbor.mac);
        seenBy.set(ip, neighbor.via);
      }
    }

    const existingByIp = new Map<string, { id: string; name: string }>();
    for (const device of existingDevices) {
      for (const ip of device.ipAddresses) existingByIp.set(ip, { id: device.id, name: device.name });
    }

    const candidates: DiscoveryCandidate[] = [...macByIp.entries()].map(([ip, mac]) => {
      const isGateway = ip === local.gateway;
      const vendorGuess = mac ? describeHardwareAddress(mac)?.vendor : undefined;
      const existing = existingByIp.get(ip);
      // A starting point only: what each host is gets worked out from what it says (identifyCandidates).
      const suggestedCategory: InfraDeviceCategory = InfraDeviceCategory.UNKNOWN;
      return {
        ip,
        mac,
        macSeenBy: seenBy.get(ip),
        vendorGuess,
        isGateway,
        alreadyKnown: Boolean(existing),
        existingDeviceId: existing?.id,
        existingDeviceName: existing?.name,
        suggestedName: isGateway ? "Router / Gateway" : (vendorGuess ?? ip),
        suggestedCategory,
      };
    });

    await this.identifyCandidates(environmentId, candidates, new Set(existingDevices.map((device) => device.name)));
    candidates.sort((a, b) => Number(b.isGateway) - Number(a.isGateway) || a.ip.localeCompare(b.ip, undefined, { numeric: true }));

    return { ...local, subnetCidr: effectiveCidr, scannedAt: new Date(), usedNmap, sweep: usedNmap ? "nmap" : "tcp", candidates };
  }

  /**
   * Works out what each host found is, so a scan's result reads as
   * devices rather than addresses: every host is looked at from outside
   * (see identity/probes.ts — no credentials, a short list of ports and
   * announcements), a few at a time. Still read-only: nothing is stored
   * until a person imports a candidate.
   */
  private async identifyCandidates(environmentId: string, candidates: DiscoveryCandidate[], takenNames: Set<string>): Promise<void> {
    const queue = [...candidates];
    const worker = async () => {
      for (let candidate = queue.shift(); candidate; candidate = queue.shift()) {
        const context: Observation[] = [];
        if (candidate.mac) context.push({ source: "arp", kind: "hardware-address", value: candidate.mac, detail: candidate.macSeenBy ? `seen by ${candidate.macSeenBy}` : undefined });
        if (candidate.isGateway) context.push({ source: "gateway", kind: "role", value: "default-gateway" });
        try {
          const { observations, classification } = await this.identity.lookAt(candidate.ip, context);
          candidate.identity = classification;
          candidate.suggestedCategory = classification.category;
          candidate.vendorGuess = classification.manufacturer?.value ?? candidate.vendorGuess;
          candidate.mac ??= observations.find((o) => o.kind === "hardware-address")?.value;
          if (!candidate.alreadyKnown) candidate.recognized = await this.identity.match(environmentId, candidate.ip, observations);
        } catch (error) {
          // One host that cannot be identified must not cost the scan its result.
          this.logger.debug(`could not identify ${candidate.ip}: ${error instanceof Error ? error.message : error}`);
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(IDENTIFY_CONCURRENCY, queue.length) }, worker));

    // A name for each: the one it gives itself, else what it is, else its address — never the same name twice.
    for (const candidate of candidates) {
      const base = shortName(candidate.identity?.hostname) ?? (candidate.identity && candidate.identity.category !== "UNKNOWN" ? candidate.identity.label : candidate.isGateway ? "Router / Gateway" : candidate.ip);
      let name = base;
      if (takenNames.has(name)) name = `${base} (${candidate.ip.split(".").slice(-1)[0]})`;
      if (takenNames.has(name)) name = `${base} (${candidate.ip})`;
      takenNames.add(name);
      candidate.suggestedName = name;
    }
  }

  /** Refuses any target outside the subnet TRACE's own machine was
   * actually detected on — the same "explicitly authorized ranges"
   * boundary `scanSubnet` already enforces by construction (it only
   * ever scans a cidr derived from this machine's own interface),
   * extended to the onboarding workflow's single-IP operations, which
   * don't go through a subnet scan first. */
  async assertAuthorizedTarget(ip: string): Promise<void> {
    const { scopes } = this.authorizedScopes();
    if (!scopes.some((scope) => isIpWithinCidr(ip, scope))) {
      throw new ForbiddenException(
        `${ip} is outside the networks TRACE is authorized to look at (${describeScopes(scopes)}) — onboarding is restricted to explicitly authorized local ranges.`,
      );
    }
  }

  /** A bare TCP-connect probe against a small, curated set of
   * well-known management ports — never a full port scan, never a
   * banner/handshake read. Each result is a *hint*, not a claim: the
   * caller (device-onboarding.service.ts) must still get a real
   * connector call to succeed before treating a protocol as actually
   * supported (PRODUCT_SPEC: "do not assume a device supports SSH
   * merely because port 22 is open"). SNMP has no entry here — it's
   * UDP, so a TCP-connect result would tell you nothing real. */
  async probeManagementPorts(ip: string): Promise<PortProbeResult[]> {
    return Promise.all(
      CANDIDATE_MANAGEMENT_PORTS.map(async ({ port, protocolHint }) => ({
        port,
        protocolHint,
        open: await this.networkDiscovery.probeTcpPort(ip, port),
      })),
    );
  }

  /** Creates a new device, or — if a device with this IP already
   * exists — merges the discovered MAC into it instead of duplicating
   * the record (PRODUCT_SPEC.md section 3: "Avoid duplicate device
   * records"). */
  async importCandidate(environmentId: string, actor: string, dto: ImportCandidateDto) {
    let existing = await this.prisma.infraDevice.findFirst({
      where: { environmentId, ipAddresses: { has: dto.ip } },
    });

    // The server looks for itself: what a client says a host is, is not evidence.
    const context: Observation[] = dto.mac ? [{ source: "arp", kind: "hardware-address", value: dto.mac }] : [];
    const { observations } = await this.identity.lookAt(dto.ip, context);
    if (!existing) {
      // Something TRACE already has, now at this address? Recognized by an identifier that belongs
      // to one device — never by a name alone. The inventory follows the device; trust does not:
      // whether a credential may be presented at the new address is the route's decision.
      const recognized = await this.identity.match(environmentId, dto.ip, observations);
      if (recognized?.strength === "strong") {
        await this.identity.moveTo(environmentId, recognized.deviceId, dto.ip, actor, recognized.by);
        existing = await this.prisma.infraDevice.findFirst({ where: { id: recognized.deviceId, environmentId } });
      }
    }

    if (existing) {
      const macAddresses = dto.mac && !existing.macAddresses.includes(dto.mac)
        ? [...existing.macAddresses, dto.mac]
        : existing.macAddresses;
      const updated = await this.devicesService.update(environmentId, existing.id, actor, { macAddresses });
      await this.auditLog.record({
        environmentId,
        actor,
        action: "discovery.import",
        targetType: "InfraDevice",
        targetId: existing.id,
        outcome: "success",
        detail: { ip: dto.ip, mac: dto.mac, result: "merged-into-existing" },
      });
      await this.identity.identify(environmentId, existing.id, actor, context);
      return { device: updated, action: "merged" as const };
    }

    const created = await this.devicesService.create(environmentId, {
      name: dto.name,
      category: dto.category,
      manufacturer: dto.vendorGuess,
      ipAddresses: [dto.ip],
      macAddresses: dto.mac ? [dto.mac] : [],
    });
    const withSource = await this.prisma.infraDevice.update({
      where: { id: created.id },
      data: { discoverySource: "discovery:scan" },
    });

    await this.auditLog.record({
      environmentId,
      actor,
      action: "discovery.import",
      targetType: "InfraDevice",
      targetId: created.id,
      outcome: "success",
      detail: { ip: dto.ip, mac: dto.mac, result: "created" },
    });

    // Keep what was seen, and let the device be called what it turned out to be.
    await this.identity.identify(environmentId, created.id, actor, context);
    const identified = await this.prisma.infraDevice.findUniqueOrThrow({ where: { id: withSource.id } });

    return { device: identified, action: "created" as const };
  }
}

function describeScopes(scopes: string[]): string {
  return scopes.length > 0 ? scopes.join(", ") : "none — set TRACE_DISCOVERY_SCOPES";
}
