import { BadRequestException, Inject, Injectable, NotFoundException } from "@nestjs/common";
import { InfraDeviceCategory, InfraManagementProtocol, InfraRelationshipType, Prisma, type InfraDevice } from "@prisma/client";
import { PrismaService } from "../../prisma/prisma.service";
import { AuditLogService } from "../audit/audit-log.service";
import { ConnectorRegistryService } from "../connectors/connector-registry.service";
import type { DiscoveredAsset } from "../connectors/connector.types";
import { CredentialsService } from "../credentials/credentials.service";
import { DeviceIdentityService } from "../identity/device-identity.service";
import type { Observation } from "../identity/observation";
import { normalizeMac } from "../identity/oui";

export interface ProxmoxDiscoveryResult {
  created: number;
  updated: number;
  totalDiscovered: number;
  /** Of those updated: guests recognized as a device TRACE already had
   * under another name — by a hardware address, or by an address. */
  recognized: number;
  /** Guests that look like a device TRACE already has, where it did not
   * join the two on its own. A person decides. */
  possibleDuplicates: { guest: string; device: string; because: string }[];
}

type Recognition = "name" | "hardware-address" | "configured-address" | "reported-address";

/**
 * Enumerates a Proxmox host's VMs and containers and reconciles them
 * into the inventory. Nothing is ever removed, and nothing a person set
 * is overwritten.
 *
 * A guest is the same device as one TRACE already has when, in order:
 *  1. it has the same name (how this always worked);
 *  2. the hypervisor's configuration gives it a hardware address that
 *     device is known to have;
 *  3. the hypervisor's configuration gives it an address that device
 *     has;
 *  4. the guest itself reports an address that device has — and that
 *     device is nothing more than an address someone imported: no
 *     credential, no access route, nothing a person set. What a guest
 *     says about itself is not allowed to take over a device that
 *     carries access.
 * Otherwise it is new — and where (4) was the only thing in the way, it
 * is listed as a possible duplicate for a person to settle.
 *
 * Recognition here is bookkeeping, never trust: it decides which row a
 * guest is recorded on. Whether a credential may be presented anywhere
 * remains the access route's decision.
 */
@Injectable()
export class ProxmoxDiscoveryService {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(ConnectorRegistryService) private readonly connectorRegistry: ConnectorRegistryService,
    @Inject(CredentialsService) private readonly credentialsService: CredentialsService,
    @Inject(AuditLogService) private readonly auditLog: AuditLogService,
    @Inject(DeviceIdentityService) private readonly identity: DeviceIdentityService,
  ) {}

  async discoverFromHypervisor(environmentId: string, actor: string, hypervisorDeviceId: string): Promise<ProxmoxDiscoveryResult> {
    const hypervisor = await this.prisma.infraDevice.findFirst({ where: { id: hypervisorDeviceId, environmentId } });
    if (!hypervisor) throw new NotFoundException("Device not found");

    const host = hypervisor.ipAddresses[0];
    if (!host) throw new BadRequestException(`Device "${hypervisor.name}" has no IP address recorded`);

    const credential = await this.credentialsService.getDecryptedForDevice(environmentId, hypervisorDeviceId, InfraManagementProtocol.PROXMOX_API);
    if (!credential) throw new BadRequestException(`No Proxmox API token enrolled for device "${hypervisor.name}"`);

    const connector = this.connectorRegistry.require(InfraManagementProtocol.PROXMOX_API);
    if (!connector.discover) throw new BadRequestException("Proxmox connector does not support discovery");

    const assets = await connector.discover({ deviceId: hypervisorDeviceId, host, credential });
    const nodes = assets.filter((asset) => asset.category === "PHYSICAL_SERVER");
    const guests = assets.filter((asset) => asset.category !== "PHYSICAL_SERVER");

    // The device that answered the Proxmox API as a node is a hypervisor: it said so, signed in to.
    await this.identity.note(
      environmentId,
      hypervisorDeviceId,
      nodes.slice(0, 16).map((node): Observation => ({ source: "proxmox", kind: "node", value: node.name, detail: `answers the Proxmox API at ${host}` })),
      ["proxmox"],
    );

    let created = 0;
    let updated = 0;
    let recognized = 0;
    const possibleDuplicates: ProxmoxDiscoveryResult["possibleDuplicates"] = [];

    for (const guest of guests) {
      const category = guest.category === "CONTAINER" ? InfraDeviceCategory.CONTAINER : InfraDeviceCategory.VIRTUAL_MACHINE;
      const macAddresses = unique((guest.macAddresses ?? []).map((mac) => normalizeMac(mac)).filter((mac): mac is string => Boolean(mac)));
      const configured = unique(guest.configuredAddresses ?? []);
      const reported = unique(guest.reportedAddresses ?? []).filter((address) => !configured.includes(address));
      const providerRef = (guest.metadata ?? {}) as Prisma.InputJsonValue;

      const found = await this.recognize(environmentId, hypervisorDeviceId, guest, macAddresses, configured, reported);
      if (found.possibleDuplicate) possibleDuplicates.push(found.possibleDuplicate);

      let device: InfraDevice;
      if (found.device) {
        const existing = found.device;
        const previousName = existing.name;
        const data: Prisma.InfraDeviceUpdateInput = { providerRef, parentDevice: { connect: { id: hypervisorDeviceId } } };
        // A guest's addresses fill in a device that has none; they never replace one it has.
        if (existing.ipAddresses.length === 0) data.ipAddresses = await this.unclaimed(environmentId, existing.id, preferNear(host, [...configured, ...reported]));
        // A device still named after its address takes the name its hypervisor gives it — unless a person named it.
        if (found.by !== "name" && isAddress(existing.name) && !existing.confirmedFields.includes("name")) {
          const taken = await this.prisma.infraDevice.findUnique({ where: { environmentId_name: { environmentId, name: guest.name } }, select: { id: true } });
          if (!taken) data.name = guest.name;
        }
        device = await this.prisma.infraDevice.update({ where: { id: existing.id }, data });
        updated++;
        if (found.by !== "name") {
          recognized++;
          await this.auditLog.record({ environmentId, actor, action: "device.recognized", targetType: "InfraDevice", targetId: existing.id, outcome: "success", detail: { as: guest.name, by: found.by, previousName, hypervisor: hypervisor.name } });
        }
      } else {
        device = await this.prisma.infraDevice.create({
          data: {
            environmentId,
            name: guest.name,
            category,
            parentDeviceId: hypervisorDeviceId,
            ipAddresses: await this.unclaimed(environmentId, undefined, preferNear(host, [...configured, ...reported])),
            macAddresses: [],
            managementProtocols: [],
            providerRef,
            discoverySource: "discovery:proxmox",
          },
        });
        created++;
      }

      // What the hypervisor says about the guest is evidence like any other: kept, and weighed with the rest.
      // The category follows it unless a person set one — or something names what the guest actually is.
      const guestType = category === InfraDeviceCategory.CONTAINER ? "lxc" : "qemu";
      const reference = guest.metadata as { vmid?: unknown; node?: unknown } | undefined;
      const observations: Observation[] = [
        { source: "proxmox", kind: "guest", value: guestType, detail: `${guestType === "lxc" ? "container" : "virtual machine"} ${String(reference?.vmid ?? "?")} on ${String(reference?.node ?? hypervisor.name)}` },
        ...macAddresses.map((mac): Observation => ({ source: "proxmox", kind: "hardware-address", value: mac, detail: "assigned in its Proxmox configuration" })),
        ...configured.map((address): Observation => ({ source: "proxmox", kind: "configured-address", value: address })),
        ...reported.map((address): Observation => ({ source: "proxmox", kind: "reported-address", value: address })),
      ];
      await this.identity.note(environmentId, device.id, observations, ["proxmox"]);

      await this.prisma.infraRelationship.upsert({
        where: {
          fromDeviceId_toDeviceId_type: {
            fromDeviceId: hypervisorDeviceId,
            toDeviceId: device.id,
            type: InfraRelationshipType.HOSTS,
          },
        },
        create: {
          environmentId,
          fromDeviceId: hypervisorDeviceId,
          toDeviceId: device.id,
          type: InfraRelationshipType.HOSTS,
          kind: "VERIFIED",
        },
        update: { kind: "VERIFIED" },
      });
    }

    await this.auditLog.record({
      environmentId,
      actor,
      action: "discovery.proxmox",
      targetType: "InfraDevice",
      targetId: hypervisorDeviceId,
      outcome: "success",
      detail: { created, updated, recognized, possibleDuplicates: possibleDuplicates.length, totalDiscovered: guests.length },
    });

    return { created, updated, totalDiscovered: guests.length, recognized, possibleDuplicates };
  }

  /** Which device, if any, a guest already is. See the class comment for the order and the reasons. */
  private async recognize(
    environmentId: string,
    hypervisorDeviceId: string,
    guest: DiscoveredAsset,
    macAddresses: string[],
    configured: string[],
    reported: string[],
  ): Promise<{ device?: InfraDevice; by?: Recognition; possibleDuplicate?: ProxmoxDiscoveryResult["possibleDuplicates"][number] }> {
    const byName = await this.prisma.infraDevice.findUnique({ where: { environmentId_name: { environmentId, name: guest.name } } });
    if (byName) return { device: byName, by: "name" };

    const others = { environmentId, NOT: { id: hypervisorDeviceId } };
    const only = async (where: Prisma.InfraDeviceWhereInput): Promise<InfraDevice | undefined> => {
      const rows = await this.prisma.infraDevice.findMany({ where: { ...others, ...where }, take: 2 });
      return rows.length === 1 ? rows[0] : undefined;
    };

    if (macAddresses.length > 0) {
      const device = await only({ macAddresses: { hasSome: unique(macAddresses.flatMap((mac) => [mac, mac.toLowerCase()])) } });
      if (device) return { device, by: "hardware-address" };
    }
    if (configured.length > 0) {
      const device = await only({ ipAddresses: { hasSome: configured } });
      if (device) return { device, by: "configured-address" };
    }
    if (reported.length > 0) {
      const device = await only({ ipAddresses: { hasSome: reported } });
      if (device) {
        if (await this.isBareImport(device)) return { device, by: "reported-address" };
        const address = reported.find((candidate) => device.ipAddresses.includes(candidate));
        return { possibleDuplicate: { guest: guest.name, device: device.name, because: `the guest reports the address ${address}, which ${device.name} has — but ${device.name} carries access or was set up by a person, so TRACE did not join them on the guest's word` } };
      }
    }
    return {};
  }

  /** A device that is nothing more than an address someone imported:
   * nothing enrolled on it, nothing a person set. */
  private async isBareImport(device: InfraDevice): Promise<boolean> {
    if (device.confirmedFields.length > 0 || device.managementProtocols.length > 0) return false;
    const [credentials, routes] = await Promise.all([this.prisma.infraCredential.count({ where: { deviceId: device.id } }), this.prisma.infraAccessRoute.count({ where: { deviceId: device.id } })]);
    return credentials === 0 && routes === 0;
  }

  /** The addresses no other device in the environment already has. */
  private async unclaimed(environmentId: string, exceptDeviceId: string | undefined, addresses: string[]): Promise<string[]> {
    if (addresses.length === 0) return [];
    const holders = await this.prisma.infraDevice.findMany({ where: { environmentId, ipAddresses: { hasSome: addresses }, ...(exceptDeviceId ? { NOT: { id: exceptDeviceId } } : {}) }, select: { ipAddresses: true } });
    const claimed = new Set(holders.flatMap((holder) => holder.ipAddresses));
    return addresses.filter((address) => !claimed.has(address));
  }
}

function unique<T>(values: T[]): T[] {
  return [...new Set(values)];
}

function isAddress(name: string): boolean {
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(name.trim());
}

/** Addresses on the hypervisor's own network first: that is where a guest is most likely reached. */
function preferNear(host: string, addresses: string[]): string[] {
  const shared = (address: string): number => {
    const a = host.split(".");
    const b = address.split(".");
    let count = 0;
    while (count < 4 && a[count] === b[count]) count++;
    return count;
  };
  return unique(addresses)
    .map((address, index) => ({ address, index, near: shared(address) }))
    .sort((x, y) => y.near - x.near || x.index - y.index)
    .map(({ address }) => address);
}
