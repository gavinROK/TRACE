import { Inject, Injectable, Logger, NotFoundException } from "@nestjs/common";
import type { InfraDevice, InfraDeviceCategory, Prisma } from "@prisma/client";
import { PrismaService } from "../../prisma/prisma.service";
import { AuditLogService } from "../audit/audit-log.service";
import { parseIdentityFacts, parseNeighborTable } from "../connectors/ssh/system-facts";
import { DiagnosticsService } from "../diagnostics/diagnostics.service";
import { classify } from "./classifier";
import { AUTHENTICATED_SOURCES, type Classification, type Observation, type ObservationSource } from "./observation";
import { describeHardwareAddress, normalizeMac } from "./oui";
import { IdentificationProbes } from "./probes";

/**
 * What TRACE knows about what a device is: the evidence, the conclusion
 * drawn from it, and what a person has corrected.
 *
 * Three rules hold everywhere in here.
 *  - **A person's word stands.** A field a person set or corrected
 *    (`confirmedFields`) is never overwritten by discovery or
 *    re-identification. The classification is still recomputed and
 *    shown beside it, so a disagreement is visible rather than silent.
 *  - **Evidence is current.** Looking again from outside replaces what
 *    was seen from outside last time; what the device said when signed
 *    in to is kept until it is asked again.
 *  - **An identifier is for recognizing, not for trusting.** A hardware
 *    address or a UPnP serial can tell TRACE that the thing at a new
 *    address is a device it already knows, so the inventory is not
 *    duplicated. It never authenticates anything: whether a credential
 *    may be presented at the new address is still decided by the host
 *    identity on the access route (ADR 0011).
 */

/** Sources that looking from outside replaces wholesale. */
const OUTSIDE_SOURCES: ObservationSource[] = ["port", "ssh-banner", "http", "tls", "mdns", "ssdp", "netbios", "reverse-dns"];
/** How many enrolled devices a scan asks for their neighbour tables, and how long it waits for them. */
const NEIGHBOR_SOURCES = 3;
const NEIGHBOR_WAIT_MS = 8_000;
/** Identity fields a person can confirm. */
export const CONFIRMABLE_FIELDS = ["name", "category", "manufacturer", "model", "operatingSystem"] as const;
export type ConfirmableField = (typeof CONFIRMABLE_FIELDS)[number];

export interface IdentityView {
  classification: Classification | null;
  identifiedAt: Date | null;
  confirmedFields: string[];
  evidence: { source: string; kind: string; value: string; detail: string | null; firstSeenAt: Date; lastSeenAt: Date }[];
}

export interface IdentityMatch {
  deviceId: string;
  name: string;
  /** What made the match, in words. */
  by: string;
  /** `strong`: an identifier that belongs to one device (a hardware address, a UPnP identifier).
   * `likely`: a name the device announces — enough to suggest, not to merge on. */
  strength: "strong" | "likely";
  /** Where TRACE last had this device, when that is not where it was just seen. */
  previousAddress?: string;
}

@Injectable()
export class DeviceIdentityService {
  private readonly logger = new Logger(DeviceIdentityService.name);

  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(IdentificationProbes) private readonly probes: IdentificationProbes,
    @Inject(DiagnosticsService) private readonly diagnostics: DiagnosticsService,
    @Inject(AuditLogService) private readonly auditLog: AuditLogService,
  ) {}

  /** Looks at an address that is not a device yet. Nothing is stored.
   * The caller has already established the address is inside an authorized scope. */
  async lookAt(ip: string, context: Observation[] = []): Promise<{ observations: Observation[]; classification: Classification }> {
    const observations = withVendors([...context, ...(await this.probes.observe(ip))]);
    return { observations, classification: classify(observations) };
  }

  /** Looks at a device again from outside, replaces what was seen from
   * outside before, and reclassifies. The caller has checked the scope. */
  async identify(environmentId: string, deviceId: string, actor: string, context: Observation[] = []): Promise<IdentityView> {
    const device = await this.requireDevice(environmentId, deviceId);
    const address = device.ipAddresses[0];
    const seen = address ? await this.probes.observe(address) : [];
    // Hardware addresses already held keep the note of where each was learned.
    const learned = new Map((await this.prisma.infraDeviceEvidence.findMany({ where: { deviceId, source: "arp", kind: "hardware-address" } })).map((row) => [row.value, row.detail ?? undefined]));
    const known = device.macAddresses.map((mac): Observation => ({ source: "arp", kind: "hardware-address", value: mac, detail: learned.get(mac) }));
    await this.record(environmentId, deviceId, withVendors([...known, ...context, ...seen]), [...OUTSIDE_SOURCES, "arp", "oui", "gateway"]);
    const classification = await this.reclassify(device);
    await this.auditLog.record({ environmentId, actor, action: "device.identify", targetType: "InfraDevice", targetId: deviceId, outcome: "success", detail: { address, category: classification.category, confidence: classification.confidence, observations: seen.length } });
    return this.view(environmentId, deviceId);
  }

  /**
   * Asks an enrolled device about itself — its system, whether it is
   * virtual, its hardware — through its access route. What a device says
   * when signed in to outranks anything inferred from outside. Never
   * throws: a device that cannot be asked simply stays as it was.
   */
  async readFacts(environmentId: string, deviceId: string, actor: string): Promise<{ read: boolean; view: IdentityView }> {
    const device = await this.requireDevice(environmentId, deviceId);
    let read = false;
    try {
      const result = await this.diagnostics.run(environmentId, deviceId, actor, "identity_facts");
      const facts = parseIdentityFacts(result.output ?? "");
      const observations: Observation[] = [];
      const add = (kind: string, value: string | undefined) => value && observations.push({ source: "ssh-facts", kind, value });
      add("os", facts.os);
      add("virtualization", facts.virtualization);
      add("manufacturer", facts.manufacturer);
      add("model", facts.model);
      add("chassis", facts.chassis);
      add("hostname", facts.hostname);
      for (const mac of facts.hardwareAddresses) add("hardware-address", mac);
      for (const product of facts.products) add("product", product);
      if (observations.length > 0) {
        await this.record(environmentId, deviceId, observations, ["ssh-facts"]);
        await this.reclassify(device);
        read = true;
      }
    } catch (error) {
      this.logger.debug(`identity facts not read for ${deviceId}: ${error instanceof Error ? error.message : error}`);
    }
    return { read, view: await this.view(environmentId, deviceId) };
  }

  /**
   * Reads an enrolled device's neighbour table and learns from it the
   * hardware addresses of other devices on its network. This is how
   * TRACE sees hardware addresses when it runs somewhere that cannot —
   * in a container, behind NAT — without being given any network
   * privilege of its own: a machine that is already on the network, and
   * that a person enrolled, is asked what it has seen. Never throws.
   */
  async learnNeighbors(environmentId: string, viaDeviceId: string, actor: string): Promise<{ read: boolean; learned: number }> {
    let neighbors: { ip: string; mac: string }[];
    let via: InfraDevice;
    try {
      via = await this.requireDevice(environmentId, viaDeviceId);
      neighbors = parseNeighborTable((await this.diagnostics.run(environmentId, viaDeviceId, actor, "neighbor_table")).output ?? "");
    } catch (error) {
      this.logger.debug(`neighbour table not read through ${viaDeviceId}: ${error instanceof Error ? error.message : error}`);
      return { read: false, learned: 0 };
    }
    const byAddress = new Map(neighbors.map((neighbor) => [neighbor.ip, neighbor.mac]));
    const devices = await this.prisma.infraDevice.findMany({ where: { environmentId, ipAddresses: { hasSome: [...byAddress.keys()] } }, select: { id: true, ipAddresses: true, macAddresses: true } });
    let learned = 0;
    for (const device of devices) {
      const mac = byAddress.get(device.ipAddresses[0]);
      if (!mac || device.id === viaDeviceId || device.macAddresses.some((known) => normalizeMac(known) === mac)) continue;
      await this.note(environmentId, device.id, [{ source: "arp", kind: "hardware-address", value: mac, detail: `seen by ${via.name}` }], ["arp", "oui"]);
      learned += 1;
    }
    return { read: true, learned };
  }

  /**
   * What the devices TRACE already signs in to have seen of the
   * hardware addresses around them: address → hardware address, and
   * which device saw it. A few devices that last answered over SSH are
   * asked for their neighbour tables (a fixed, read-only diagnostic).
   *
   * This is how a scan learns hardware addresses when TRACE itself
   * cannot see any — in a container there is no neighbour table to
   * read — without TRACE being given the host's network. Best effort
   * and bounded: a device that does not answer in time is skipped.
   * Never throws.
   */
  async neighborsSeenByEnrolled(environmentId: string, actor: string, limit = NEIGHBOR_SOURCES): Promise<Map<string, { mac: string; via: string }>> {
    const seen = new Map<string, { mac: string; via: string }>();
    let sources: { deviceId: string; device: { name: string } }[];
    try {
      sources = await this.prisma.infraAccessRoute.findMany({
        where: { environmentId, protocol: "SSH", lastContactOk: true, credentialWithheldAt: null, NOT: { hostKeyFingerprint: null } },
        orderBy: { lastContactAt: "desc" },
        take: limit,
        select: { deviceId: true, device: { select: { name: true } } },
      });
    } catch {
      return seen;
    }
    const ask = async (source: { deviceId: string; device: { name: string } }): Promise<void> => {
      try {
        const result = await this.diagnostics.run(environmentId, source.deviceId, actor, "neighbor_table");
        for (const neighbor of parseNeighborTable(result.output ?? "")) if (!seen.has(neighbor.ip)) seen.set(neighbor.ip, { mac: neighbor.mac, via: source.device.name });
      } catch (error) {
        this.logger.debug(`neighbour table not read through ${source.deviceId}: ${error instanceof Error ? error.message : error}`);
      }
    };
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([Promise.all(sources.map(ask)), new Promise<void>((resolve) => (timer = setTimeout(resolve, NEIGHBOR_WAIT_MS)))]);
    if (timer) clearTimeout(timer);
    return seen;
  }

  async view(environmentId: string, deviceId: string): Promise<IdentityView> {
    const device = await this.requireDevice(environmentId, deviceId);
    const evidence = await this.prisma.infraDeviceEvidence.findMany({ where: { deviceId }, orderBy: [{ source: "asc" }, { kind: "asc" }, { value: "asc" }], take: 400 });
    return {
      classification: (device.classification as unknown as Classification | null) ?? null,
      identifiedAt: device.identifiedAt,
      confirmedFields: device.confirmedFields,
      evidence: evidence.map(({ source, kind, value, detail, firstSeenAt, lastSeenAt }) => ({ source, kind, value, detail, firstSeenAt, lastSeenAt })),
    };
  }

  /**
   * Whether something just seen at an address is a device TRACE already
   * has — by an identifier that belongs to one device, not by the
   * address. Used to avoid a duplicate when a device's address changed.
   */
  async match(environmentId: string, ip: string, observations: readonly Observation[]): Promise<IdentityMatch | undefined> {
    const at = async (device: { id: string; name: string; ipAddresses: string[] }, by: string, strength: IdentityMatch["strength"]): Promise<IdentityMatch> => ({
      deviceId: device.id,
      name: device.name,
      by,
      strength,
      previousAddress: device.ipAddresses.includes(ip) ? undefined : device.ipAddresses[0],
    });
    const select = { id: true, name: true, ipAddresses: true };

    // A hardware address the device did not make up for itself.
    const macs = observations
      .filter((o) => o.kind === "hardware-address")
      .map((o) => describeHardwareAddress(o.value))
      .filter((address): address is NonNullable<typeof address> => Boolean(address) && !address?.randomized)
      .map((address) => address.mac);
    if (macs.length > 0) {
      const variants = [...new Set(macs.flatMap((mac) => [mac, mac.toLowerCase()]))];
      const byMac = await this.prisma.infraDevice.findMany({ where: { environmentId, macAddresses: { hasSome: variants } }, select, take: 2 });
      if (byMac.length === 1) return at(byMac[0], "its hardware address", "strong");
    }

    // An identifier the device states about itself.
    const stated = observations.filter((o) => o.source === "ssdp" && (o.kind === "udn" || o.kind === "serial"));
    for (const identifier of stated) {
      const rows = await this.prisma.infraDeviceEvidence.findMany({ where: { environmentId, source: "ssdp", kind: identifier.kind, value: identifier.value }, select: { device: { select } }, take: 2 });
      if (rows.length === 1) return at(rows[0].device, "the identifier in its UPnP description", "strong");
    }

    // A name it announces: enough to suggest it is the same device, not to merge on.
    const hostname = observations.find((o) => o.source === "mdns" && o.kind === "hostname")?.value;
    if (hostname) {
      const rows = await this.prisma.infraDeviceEvidence.findMany({ where: { environmentId, source: "mdns", kind: "hostname", value: hostname }, select: { device: { select } }, take: 2 });
      if (rows.length === 1 && !rows[0].device.ipAddresses.includes(ip)) return at(rows[0].device, `the name it announces (${hostname})`, "likely");
    }
    return undefined;
  }

  /** A known device was seen at a new address: the inventory follows it.
   * Nothing about trust moves with it — the route decides that. */
  async moveTo(environmentId: string, deviceId: string, ip: string, actor: string, by: string): Promise<void> {
    const device = await this.requireDevice(environmentId, deviceId);
    const from = device.ipAddresses[0] ?? null;
    if (from === ip) return;
    await this.prisma.infraDevice.update({ where: { id: deviceId }, data: { ipAddresses: [ip, ...device.ipAddresses.filter((address) => address !== ip)] } });
    await this.auditLog.record({ environmentId, actor, action: "device.address-changed", targetType: "InfraDevice", targetId: deviceId, outcome: "success", detail: { from, to: ip, recognizedBy: by } });
  }

  /** Evidence from a source that is not a probe (a hypervisor's inventory, a neighbour table read through another device). */
  async note(environmentId: string, deviceId: string, observations: Observation[], replacing: ObservationSource[]): Promise<void> {
    const device = await this.requireDevice(environmentId, deviceId);
    await this.record(environmentId, deviceId, withVendors(observations), replacing);
    await this.reclassify(device);
  }

  // ---------------------------------------------------------------

  private async requireDevice(environmentId: string, deviceId: string): Promise<InfraDevice> {
    const device = await this.prisma.infraDevice.findFirst({ where: { id: deviceId, environmentId } });
    if (!device) throw new NotFoundException("Device not found");
    return device;
  }

  /** Replaces the evidence of the given sources with what was just observed, keeping first-seen times for what is still there. */
  private async record(environmentId: string, deviceId: string, observations: Observation[], replacing: ObservationSource[]): Promise<void> {
    const key = (o: { source: string; kind: string; value: string }) => `${o.source}|${o.kind}|${o.value}`;
    const incoming = new Map(observations.filter((o) => replacing.includes(o.source)).map((o) => [key({ ...o, value: o.value.slice(0, 300) }), o]));
    const existing = await this.prisma.infraDeviceEvidence.findMany({ where: { deviceId, source: { in: replacing } }, select: { id: true, source: true, kind: true, value: true } });
    const existingKeys = new Set(existing.map(key));
    const stale = existing.filter((row) => !incoming.has(key(row))).map((row) => row.id);
    const still = existing.filter((row) => incoming.has(key(row))).map((row) => row.id);
    const fresh = [...incoming.entries()].filter(([k]) => !existingKeys.has(k)).map(([, o]) => ({ environmentId, deviceId, source: o.source, kind: o.kind, value: o.value.slice(0, 300), detail: o.detail?.slice(0, 500) ?? null }));
    const now = new Date();
    await this.prisma.$transaction([
      this.prisma.infraDeviceEvidence.deleteMany({ where: { id: { in: stale } } }),
      this.prisma.infraDeviceEvidence.updateMany({ where: { id: { in: still } }, data: { lastSeenAt: now } }),
      this.prisma.infraDeviceEvidence.createMany({ data: fresh, skipDuplicates: true }),
    ]);
  }

  /** Draws the conclusion from everything held, and applies it to the
   * device where a person has not said otherwise. */
  private async reclassify(device: InfraDevice): Promise<Classification> {
    const rows = await this.prisma.infraDeviceEvidence.findMany({ where: { deviceId: device.id } });
    const observations = rows.map((row): Observation => ({ source: row.source as ObservationSource, kind: row.kind, value: row.value, detail: row.detail ?? undefined }));
    const classification = classify(observations);
    const current = await this.prisma.infraDevice.findUniqueOrThrow({ where: { id: device.id } });
    const confirmed = new Set(current.confirmedFields);
    const data: Prisma.InfraDeviceUpdateInput = { classification: classification as unknown as Prisma.InputJsonValue, identifiedAt: new Date() };

    if (!confirmed.has("category")) {
      const authoritative = observations.some((o) => AUTHENTICATED_SOURCES.has(o.source));
      // "Unknown" replaces only the old placeholder category; it never erases something more specific
      // that a hypervisor's inventory or an earlier, better look established.
      if (classification.category !== "UNKNOWN") data.category = classification.category;
      else if (current.category === "GENERIC_NETWORK_DEVICE" && !authoritative) data.category = "UNKNOWN" satisfies InfraDeviceCategory;
    }
    // A hardware-address guess (who made the interface) is shown with its caveat; it is not written down as the manufacturer.
    for (const field of ["manufacturer", "model", "operatingSystem"] as const) {
      const attribute = classification[field];
      if (!confirmed.has(field) && attribute && attribute.confidence >= 60) data[field] = attribute.value;
    }
    const addresses = [...new Set([...current.macAddresses.map((mac) => normalizeMac(mac) ?? mac), ...observations.filter((o) => o.kind === "hardware-address").map((o) => normalizeMac(o.value)).filter((mac): mac is string => Boolean(mac))])];
    if (addresses.length !== current.macAddresses.length || addresses.some((mac, index) => mac !== current.macAddresses[index])) data.macAddresses = addresses;

    // A device still named after its address takes the name it gives itself.
    const own = shortName(classification.hostname);
    if (!confirmed.has("name") && own && own !== current.name && (current.ipAddresses.includes(current.name) || /^\d{1,3}(\.\d{1,3}){3}$/.test(current.name))) {
      const taken = await this.prisma.infraDevice.findFirst({ where: { environmentId: current.environmentId, name: own, NOT: { id: current.id } }, select: { id: true } });
      if (!taken) data.name = own;
    }
    await this.prisma.infraDevice.update({ where: { id: device.id }, data });
    return classification;
  }
}

/** Adds, for each hardware address observed, who the registry lists for its prefix — as its own observation. */
function withVendors(observations: Observation[]): Observation[] {
  const result = [...observations];
  for (const o of observations) {
    if (o.kind !== "hardware-address") continue;
    const address = describeHardwareAddress(o.value);
    if (address?.vendor && !result.some((candidate) => candidate.source === "oui" && candidate.value === address.vendor)) result.push({ source: "oui", kind: "vendor", value: address.vendor, detail: address.mac });
  }
  return result;
}

/** "nas01.local" / "nas01.lan." → "nas01". A bare name, or nothing. */
export function shortName(hostname: string | undefined): string | undefined {
  const name = hostname?.replace(/\.$/, "").split(".")[0]?.trim();
  return name && /^[\w-]{1,63}$/.test(name) && !/^\d+$/.test(name) ? name : undefined;
}

/** Which identity fields of an update a person is setting — recorded so discovery leaves them alone. */
export function confirmedBy(actor: string, current: Pick<InfraDevice, ConfirmableField | "confirmedFields">, changes: Partial<Record<ConfirmableField, unknown>>): string[] | undefined {
  if (!actor.startsWith("user:")) return undefined;
  const set = CONFIRMABLE_FIELDS.filter((field) => changes[field] !== undefined && changes[field] !== current[field]);
  if (set.length === 0) return undefined;
  return [...new Set([...(current.confirmedFields ?? []), ...set])];
}
