import { Controller, Get, Inject, ServiceUnavailableException } from "@nestjs/common";
import { PrismaService } from "../prisma/prisma.service";

interface HealthResponse {
  status: "ok";
  timestamp: string;
}

interface ReadinessResponse extends HealthResponse {
  database: "ok";
  version: string;
}

@Controller("health")
export class HealthController {
  constructor(@Inject(PrismaService) private readonly prisma: PrismaService) {}

  /** Liveness: the process is up and answering. */
  @Get()
  check(): HealthResponse {
    return { status: "ok", timestamp: new Date().toISOString() };
  }

  /**
   * Readiness: the process can do its job — it can reach its database.
   * This is what a container health check and a reverse proxy should
   * ask, so that an API that is up but cut off from PostgreSQL is
   * reported unhealthy (503) rather than "ok". Says nothing about why
   * it failed: the reason goes to the log, not to an unauthenticated
   * caller.
   */
  @Get("ready")
  async ready(): Promise<ReadinessResponse> {
    try {
      await this.prisma.$queryRaw`SELECT 1`;
    } catch (error) {
      console.error(`readiness check failed: ${error instanceof Error ? error.message : error}`);
      throw new ServiceUnavailableException({ status: "unavailable", database: "unreachable" });
    }
    return { status: "ok", database: "ok", version: process.env.TRACE_VERSION ?? "dev", timestamp: new Date().toISOString() };
  }
}
