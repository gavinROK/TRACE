import { ServiceUnavailableException } from "@nestjs/common";
import { HealthController } from "./health.controller";

describe("HealthController", () => {
  const prisma = { $queryRaw: jest.fn() };
  const controller = new HealthController(prisma as never);

  beforeEach(() => jest.clearAllMocks());

  it("reports ok status with an ISO timestamp", () => {
    const result = controller.check();
    expect(result.status).toBe("ok");
    expect(new Date(result.timestamp).toISOString()).toBe(result.timestamp);
  });

  it("is ready only when the database answers, and says which version is running", async () => {
    prisma.$queryRaw.mockResolvedValue([{ "?column?": 1 }]);
    process.env.TRACE_VERSION = "9.9.9";
    expect(await controller.ready()).toMatchObject({ status: "ok", database: "ok", version: "9.9.9" });
    delete process.env.TRACE_VERSION;
  });

  it("reports 503 — without the reason — when the database cannot be reached", async () => {
    const spy = jest.spyOn(console, "error").mockImplementation(() => undefined);
    prisma.$queryRaw.mockRejectedValue(new Error("connect ECONNREFUSED 10.0.0.9:5432 password=hunter2"));

    let thrown: unknown;
    try {
      await controller.ready();
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ServiceUnavailableException);
    expect(JSON.stringify((thrown as ServiceUnavailableException).getResponse())).not.toContain("ECONNREFUSED");
    spy.mockRestore();
  });
});
