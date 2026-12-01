import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { HttpException } from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import { firstValueFrom, of } from "rxjs";
import { Counts } from "./counts.decorator";
import { PlanLimitInterceptor } from "./plan-limit.interceptor";
import { PlanService, SELF_HOSTED_PLAN, type Plan } from "./plan.service";

const counting = (n: number) => ({ count: jest.fn(async () => n) });
function serviceWith(plan: Plan, used: { environments?: number; devices?: number; operators?: number } = {}) {
  const prisma = { infraEnvironment: counting(used.environments ?? 0), infraDevice: counting(used.devices ?? 0), traceUser: counting(used.operators ?? 0), infraCredential: counting(0) };
  const service = new PlanService(prisma as never);
  jest.spyOn(service, "current").mockReturnValue(plan);
  return { service, prisma };
}
const SMALL: Plan = { id: "small", name: "Small", limits: { environments: 1, devices: 10, operators: 2 } };

describe("a plan's limits", () => {
  it("refuse nothing, and count nothing, on a self-hosted installation", async () => {
    const { service, prisma } = serviceWith(SELF_HOSTED_PLAN, { devices: 50_000 });
    await expect(service.assertRoomFor("devices")).resolves.toBeUndefined();
    await expect(service.assertRoomFor("environments")).resolves.toBeUndefined();
    await expect(service.assertRoomFor("operators")).resolves.toBeUndefined();
    expect(prisma.infraDevice.count).not.toHaveBeenCalled();
  });

  it("allow one more while there is room", async () => {
    const { service } = serviceWith(SMALL, { devices: 9 });
    await expect(service.assertRoomFor("devices")).resolves.toBeUndefined();
  });

  it("refuse one more at the limit — as a plan matter (402), not as a permission matter (403)", async () => {
    const { service } = serviceWith(SMALL, { devices: 10 });
    const refusal = (await service.assertRoomFor("devices").catch((error: unknown) => error)) as HttpException;
    expect(refusal).toBeInstanceOf(HttpException);
    expect(refusal.getStatus()).toBe(402);
    expect(refusal.getResponse()).toMatchObject({ code: "PLAN_LIMIT", limit: "devices", message: "This installation's plan allows 10 devices, and it already has 10." });
  });
});

describe("PlanLimitInterceptor", () => {
  class Routes {
    @Counts("devices")
    create() {}
    list() {}
  }
  const context = (handler: () => void) => ({ getHandler: () => handler }) as never;
  const next = { handle: jest.fn(() => of("handled")) };

  it("asks the plan before a route that creates something counted, and lets it through when there is room", async () => {
    const { service } = serviceWith(SMALL, { devices: 3 });
    const interceptor = new PlanLimitInterceptor(new Reflector(), service);
    await expect(firstValueFrom(await interceptor.intercept(context(Routes.prototype.create), next))).resolves.toBe("handled");
  });

  it("stops the route from running at all when the plan has no room", async () => {
    const { service } = serviceWith(SMALL, { devices: 10 });
    const interceptor = new PlanLimitInterceptor(new Reflector(), service);
    next.handle.mockClear();
    await expect(interceptor.intercept(context(Routes.prototype.create), next)).rejects.toMatchObject({ status: 402 });
    expect(next.handle).not.toHaveBeenCalled();
  });

  it("does not consult the plan for a route that creates nothing counted", async () => {
    const { service } = serviceWith(SMALL, { devices: 10 });
    const room = jest.spyOn(service, "assertRoomFor");
    await new PlanLimitInterceptor(new Reflector(), service).intercept(context(Routes.prototype.list), next);
    expect(room).not.toHaveBeenCalled();
  });
});

describe("a plan is never an input to a permission", () => {
  const filesUnder = (dir: string): string[] => readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? filesUnder(path) : path.endsWith(".ts") && !path.endsWith(".spec.ts") ? [path] : [];
  });
  const infra = join(__dirname, "..");
  // Everything that decides who may do what: roles, permissions, the guard, sessions and tokens.
  const deciding = [...filesUnder(join(infra, "authz")), ...filesUnder(join(infra, "auth"))];

  it("nothing that decides who may do what imports anything about plans", () => {
    expect(deciding.length).toBeGreaterThan(5);
    const offenders = deciding.filter((path) => /from\s+["'][^"']*\/plan(\/|["'])/.test(readFileSync(path, "utf8")));
    expect(offenders).toEqual([]);
  });
});
