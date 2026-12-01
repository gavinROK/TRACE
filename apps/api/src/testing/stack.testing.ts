import type { AddressInfo } from "node:net";
import { ValidationPipe, type INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { PrismaClient } from "@prisma/client";
import { InfraModule } from "../infra/infra.module";
import { PrismaService } from "../prisma/prisma.service";

/**
 * Shared by the full-stack integration specs: the real TRACE API (HTTP
 * → guard → validation → controllers → services → Prisma) on a real
 * PostgreSQL database. Nothing here is mocked; the only substitution is
 * which database the real Prisma client points at.
 */

/** The database must be a throwaway: these specs truncate tables. */
export function assertThrowawayDatabase(url: string): void {
  const parsed = new URL(url);
  if (!/_test$/.test(parsed.pathname)) throw new Error("The stack-test database name must end in _test — these specs delete data freely");
}

/** Real Prisma on a real database. Where Prisma's native query engine
 * can't be installed, TRACE_STACK_PRISMA_CLIENT may point at a client
 * generated with `engineType = "client"` (same schema, same queries). */
export function createStackPrisma(url: string): PrismaClient {
  const alternative = process.env.TRACE_STACK_PRISMA_CLIENT;
  if (!alternative) return new PrismaClient({ datasources: { db: { url } } });
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { PrismaClient: Alternative } = require(alternative) as { PrismaClient: new (options: unknown) => PrismaClient };
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { PrismaPg } = require("@prisma/adapter-pg") as { PrismaPg: new (options: { connectionString: string }) => unknown };
  return new Alternative({ adapter: new PrismaPg({ connectionString: url }) });
}

export async function truncateStackTables(prisma: PrismaClient): Promise<void> {
  await prisma.$executeRawUnsafe(
    `TRUNCATE TABLE "infra_command_runs", "ai_pending_actions", "infra_audit_log_entries", "infra_credentials", "infra_devices", "infra_environments", "trace_sessions", "trace_users", "organization_members", "infra_environment_grants", "trace_invites", "infra_api_clients", "organizations" RESTART IDENTITY CASCADE`,
  );
}

/** Boots the API exactly as main.ts configures it (same global
 * validation), listening on a loopback port. */
export async function bootStackApp(prisma: PrismaClient): Promise<{ app: INestApplication; origin: string }> {
  const moduleRef = await Test.createTestingModule({ imports: [InfraModule] }).overrideProvider(PrismaService).useValue(prisma).compile();
  const app = moduleRef.createNestApplication();
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
  app.enableShutdownHooks();
  await app.listen(0, "127.0.0.1");
  return { app, origin: `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}` };
}

export interface StackResponse {
  status: number;
  json: Record<string, unknown>;
  text: string;
  cookie: string | null;
}

export function stackCaller(origin: () => string) {
  return async (method: string, path: string, headers: Record<string, string> = {}, body?: unknown): Promise<StackResponse> => {
    const response = await fetch(`${origin()}${path}`, {
      method,
      headers: { ...(body === undefined ? {} : { "Content-Type": "application/json" }), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    let json: unknown = undefined;
    try {
      json = text ? JSON.parse(text) : undefined;
    } catch {
      json = text;
    }
    return { status: response.status, json: json as Record<string, unknown>, text, cookie: response.headers.get("set-cookie") };
  };
}
