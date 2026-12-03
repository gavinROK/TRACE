import { BadRequestException, ConflictException, Inject, Injectable, NotFoundException } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import { PrismaService } from "../../prisma/prisma.service";
import { AuditLogService } from "../audit/audit-log.service";
import { InfraDevicesService } from "../devices/devices.service";

/** How many devices a map remembers a place for, and how far from the middle one may be put. */
export const MAX_PLACED_DEVICES = 5_000;
export const MAX_COORDINATE = 200_000;
/** How many connections people may draw in one environment. */
export const MAX_MANUAL_LINKS = 5_000;

export interface MapPosition {
  x: number;
  y: number;
}

/**
 * The map: what there is (devices), how it relates (relationships), and
 * where people have put things (a layout).
 *
 * Relationships come from three places and are never mixed up
 * (ADR 0017):
 *  - VERIFIED: read from a system that knows — a hypervisor naming its guests;
 *  - INFERRED: something TRACE concluded;
 *  - MANUAL: drawn by a person. TRACE did not see it. It is theirs to
 *    add and to remove, and nothing TRACE does on its own creates one.
 *
 * TRACE never draws a line to make the picture look complete.
 */
@Injectable()
export class TopologyService {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(InfraDevicesService) private readonly devicesService: InfraDevicesService,
    @Inject(AuditLogService) private readonly auditLog: AuditLogService,
  ) {}

  async getSnapshot(environmentId: string) {
    const [devices, relationships, summary, layout] = await Promise.all([
      this.prisma.infraDevice.findMany({ where: { environmentId }, orderBy: { name: "asc" } }),
      this.prisma.infraRelationship.findMany({ where: { environmentId }, orderBy: { createdAt: "asc" } }),
      this.devicesService.getDashboardSummary(environmentId),
      this.prisma.infraTopologyLayout.findUnique({ where: { environmentId } }),
    ]);
    const known = new Set(devices.map((device) => device.id));

    return {
      nodes: devices.map((device) => ({
        id: device.id,
        name: device.name,
        category: device.category,
        onlineState: device.onlineState,
        enrollmentStatus: device.enrollmentStatus,
        parentDeviceId: device.parentDeviceId,
        // Where it is, so a map can put devices that share a network together. Nothing here is a secret:
        // the same address is in the device list this caller may already read.
        address: device.ipAddresses[0] ?? null,
      })),
      edges: relationships.map((relationship) => ({
        id: relationship.id,
        from: relationship.fromDeviceId,
        to: relationship.toDeviceId,
        type: relationship.type,
        kind: relationship.kind,
      })),
      // Only places for devices that still exist: a device that was removed takes its place with it.
      layout: { positions: Object.fromEntries(Object.entries(readPositions(layout?.positions)).filter(([deviceId]) => known.has(deviceId))) },
      summary,
    };
  }

  /**
   * A person says: this device hangs off that one. `from` is the device
   * nearer the rest of the network (the switch), `to` the one that
   * reaches the network through it (the server).
   */
  async addLink(environmentId: string, actor: string, fromDeviceId: string, toDeviceId: string) {
    if (fromDeviceId === toDeviceId) throw new BadRequestException("A device cannot be connected to itself.");
    const devices = await this.prisma.infraDevice.findMany({ where: { environmentId, id: { in: [fromDeviceId, toDeviceId] } }, select: { id: true, name: true } });
    const from = devices.find((device) => device.id === fromDeviceId);
    const to = devices.find((device) => device.id === toDeviceId);
    // The same answer for a device that does not exist and for one in another environment.
    if (!from || !to) throw new NotFoundException("Device not found");

    const relationships = await this.prisma.infraRelationship.findMany({ where: { environmentId }, select: { fromDeviceId: true, toDeviceId: true, type: true, kind: true } });
    if (relationships.some((existing) => (existing.fromDeviceId === fromDeviceId && existing.toDeviceId === toDeviceId) || (existing.fromDeviceId === toDeviceId && existing.toDeviceId === fromDeviceId))) {
      throw new ConflictException(`${from.name} and ${to.name} are already connected on the map.`);
    }
    if (relationships.filter((existing) => existing.kind === "MANUAL").length >= MAX_MANUAL_LINKS) {
      throw new ConflictException(`This environment already has ${MAX_MANUAL_LINKS} connections drawn by hand.`);
    }
    // "Hangs off" has to mean something: a device cannot end up downstream of itself.
    if (reaches(relationships, toDeviceId, fromDeviceId)) {
      throw new ConflictException(`${from.name} already hangs off ${to.name}, directly or through other devices. Remove that connection first.`);
    }

    const link = await this.prisma.infraRelationship.create({
      data: { environmentId, fromDeviceId, toDeviceId, type: "CONNECTED_TO", kind: "MANUAL", createdBy: actor },
    });
    await this.auditLog.record({
      environmentId,
      actor,
      action: "topology.link.create",
      targetType: "InfraRelationship",
      targetId: link.id,
      outcome: "success",
      detail: { from: from.name, to: to.name, fromDeviceId, toDeviceId },
    });
    return { id: link.id, from: link.fromDeviceId, to: link.toDeviceId, type: link.type, kind: link.kind };
  }

  /** Only what a person drew can be removed by a person. What TRACE read or concluded is its own record. */
  async removeLink(environmentId: string, actor: string, relationshipId: string): Promise<void> {
    const link = await this.prisma.infraRelationship.findFirst({
      where: { id: relationshipId, environmentId },
      include: { fromDevice: { select: { name: true } }, toDevice: { select: { name: true } } },
    });
    if (!link) throw new NotFoundException("Connection not found");
    if (link.kind !== "MANUAL") {
      throw new ConflictException("This connection was recorded by TRACE, not drawn by a person, so it cannot be removed by hand. It goes away when what it was read from no longer reports it.");
    }
    await this.prisma.infraRelationship.delete({ where: { id: link.id } });
    await this.auditLog.record({
      environmentId,
      actor,
      action: "topology.link.delete",
      targetType: "InfraRelationship",
      targetId: link.id,
      outcome: "success",
      detail: { from: link.fromDevice.name, to: link.toDevice.name, fromDeviceId: link.fromDeviceId, toDeviceId: link.toDeviceId, drawnBy: link.createdBy },
    });
  }

  /**
   * Remembers where devices were put. `changes` is merged into what is
   * kept: a position sets a device's place, `null` gives it back to the
   * automatic layout. Moving a card is not written to the audit log —
   * it changes how the map looks, not what is true about the network.
   */
  async placeDevices(environmentId: string, actor: string, changes: unknown): Promise<{ positions: Record<string, MapPosition> }> {
    const requested = readChanges(changes);
    const ids = Object.keys(requested);
    const known = new Set((await this.prisma.infraDevice.findMany({ where: { environmentId, id: { in: ids } }, select: { id: true } })).map((device) => device.id));
    if (ids.some((id) => !known.has(id))) throw new NotFoundException("Device not found");

    const positions = await this.prisma.$transaction(async (tx) => {
      const current = readPositions((await tx.infraTopologyLayout.findUnique({ where: { environmentId } }))?.positions);
      for (const [deviceId, position] of Object.entries(requested)) {
        if (position === null) delete current[deviceId];
        else current[deviceId] = position;
      }
      if (Object.keys(current).length > MAX_PLACED_DEVICES) throw new BadRequestException(`A map keeps a place for at most ${MAX_PLACED_DEVICES} devices.`);
      const data = { positions: current as unknown as Prisma.InputJsonValue, updatedBy: actor };
      await tx.infraTopologyLayout.upsert({ where: { environmentId }, create: { environmentId, ...data }, update: data });
      return current;
    });
    return { positions };
  }

  /** Forgets every place anyone chose: the whole map goes back to the automatic layout. */
  async resetLayout(environmentId: string, actor: string): Promise<void> {
    const removed = await this.prisma.infraTopologyLayout.deleteMany({ where: { environmentId } });
    if (removed.count === 0) return;
    await this.auditLog.record({ environmentId, actor, action: "topology.layout.reset", targetType: "InfraEnvironment", targetId: environmentId, outcome: "success" });
  }
}

/** Whether `target` can be reached from `start` by following connections downstream. */
function reaches(relationships: readonly { fromDeviceId: string; toDeviceId: string }[], start: string, target: string): boolean {
  const seen = new Set<string>([start]);
  const queue = [start];
  while (queue.length > 0) {
    const at = queue.shift()!;
    for (const relationship of relationships) {
      if (relationship.fromDeviceId !== at || seen.has(relationship.toDeviceId)) continue;
      if (relationship.toDeviceId === target) return true;
      seen.add(relationship.toDeviceId);
      queue.push(relationship.toDeviceId);
    }
  }
  return false;
}

function isPosition(value: unknown): value is MapPosition {
  if (!value || typeof value !== "object") return false;
  const { x, y } = value as { x?: unknown; y?: unknown };
  return typeof x === "number" && typeof y === "number" && Number.isFinite(x) && Number.isFinite(y) && Math.abs(x) <= MAX_COORDINATE && Math.abs(y) <= MAX_COORDINATE;
}

/** What is stored, read defensively: anything that is not a position is dropped rather than trusted. */
function readPositions(stored: unknown): Record<string, MapPosition> {
  if (!stored || typeof stored !== "object" || Array.isArray(stored)) return {};
  const positions: Record<string, MapPosition> = {};
  for (const [deviceId, value] of Object.entries(stored as Record<string, unknown>)) {
    if (isPosition(value)) positions[deviceId] = { x: value.x, y: value.y };
  }
  return positions;
}

/** What a caller sent: every entry must be a position or null, or the whole request is refused. */
function readChanges(changes: unknown): Record<string, MapPosition | null> {
  if (!changes || typeof changes !== "object" || Array.isArray(changes)) throw new BadRequestException("positions must be an object of device id to { x, y } or null.");
  const entries = Object.entries(changes as Record<string, unknown>);
  if (entries.length === 0) throw new BadRequestException("Nothing to place.");
  if (entries.length > MAX_PLACED_DEVICES) throw new BadRequestException(`At most ${MAX_PLACED_DEVICES} devices can be placed at once.`);
  const requested: Record<string, MapPosition | null> = {};
  for (const [deviceId, value] of entries) {
    if (value === null) requested[deviceId] = null;
    else if (isPosition(value)) requested[deviceId] = { x: Math.round(value.x), y: Math.round(value.y) };
    else throw new BadRequestException(`The place given for ${deviceId} is not a position: it needs finite x and y within ±${MAX_COORDINATE}.`);
  }
  return requested;
}
