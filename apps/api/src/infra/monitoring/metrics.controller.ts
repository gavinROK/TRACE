import { BadRequestException, Controller, Get, Inject, NotFoundException, Param, Query, UseGuards } from "@nestjs/common";
import { InfraMetricKind } from "@prisma/client";
import { PrismaService } from "../../prisma/prisma.service";
import { TraceAccessGuard } from "../auth/trace-access.guard";

const DEFAULT_WINDOW_MINUTES = 24 * 60;
const LONGEST_WINDOW_MINUTES = 90 * 24 * 60;
const MOST_SAMPLES = 5000;

@UseGuards(TraceAccessGuard)
@Controller("infra/environments/:environmentId/devices/:deviceId/metrics")
export class MetricsController {
  constructor(@Inject(PrismaService) private readonly prisma: PrismaService) {}

  /**
   * A device's metric history. The device is looked up *in the
   * environment named in the path*: the guard established that the
   * caller may read that environment, and nothing here may reach a
   * device anywhere else by its id alone.
   */
  @Get()
  async history(
    @Param("environmentId") environmentId: string,
    @Param("deviceId") deviceId: string,
    @Query("kind") kind: string | undefined,
    @Query("sinceMinutes") sinceMinutes: string | undefined,
  ) {
    if (kind !== undefined && !(kind in InfraMetricKind)) throw new BadRequestException(`"${kind}" is not a metric kind.`);
    const minutes = sinceMinutes === undefined ? DEFAULT_WINDOW_MINUTES : Number(sinceMinutes);
    if (!Number.isFinite(minutes) || minutes <= 0) throw new BadRequestException("sinceMinutes must be a positive number.");
    const device = await this.prisma.infraDevice.findFirst({ where: { id: deviceId, environmentId }, select: { id: true } });
    if (!device) throw new NotFoundException("Device not found");

    const since = new Date(Date.now() - Math.min(minutes, LONGEST_WINDOW_MINUTES) * 60 * 1000);
    return this.prisma.infraMetricSample.findMany({
      where: { deviceId: device.id, kind: kind as InfraMetricKind | undefined, collectedAt: { gte: since } },
      orderBy: { collectedAt: "asc" },
      take: MOST_SAMPLES,
    });
  }
}
