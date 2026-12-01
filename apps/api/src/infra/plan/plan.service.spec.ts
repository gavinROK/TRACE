import { PlanService, SELF_HOSTED_PLAN } from "./plan.service";

describe("PlanService", () => {
  const count = (n: number) => ({ count: jest.fn(async () => n) });
  const prisma = { infraEnvironment: count(2), infraDevice: count(17), traceUser: count(1), infraCredential: count(5) };
  const service = new PlanService(prisma as never);

  it("a self-hosted installation is limited in nothing", () => {
    expect(service.current()).toBe(SELF_HOSTED_PLAN);
    expect(Object.values(SELF_HOSTED_PLAN.limits).every((limit) => limit === null)).toBe(true);
  });

  it("reports what is actually in use, counted from the database", async () => {
    await expect(service.status()).resolves.toEqual({
      edition: "self-hosted",
      plan: { id: "self-hosted", name: "Self-hosted", limits: { environments: null, devices: null, operators: null } },
      usage: { environments: 2, devices: 17, operators: 1, credentials: 5 },
    });
  });
});
