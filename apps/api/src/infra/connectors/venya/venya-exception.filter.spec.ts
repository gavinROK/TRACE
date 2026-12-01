import type { ArgumentsHost } from "@nestjs/common";
import { VenyaAbortedError, VenyaApiError, VenyaConfigError, VenyaSessionExpiredError, VenyaTimeoutError, VenyaUnreachableError } from "./venya-client";
import { VenyaExceptionFilter, venyaHttpException } from "./venya-exception.filter";

describe("VenyaExceptionFilter", () => {
  it("reports an expired venya session as 409 with a machine-readable code — never 401, which would read as a dead TRACE login", () => {
    const http = venyaHttpException(new VenyaSessionExpiredError());

    expect(http.getStatus()).toBe(409);
    expect(http.getResponse()).toMatchObject({ statusCode: 409, code: "VENYA_SESSION_EXPIRED", message: expect.stringContaining("venya login") });
  });

  it("reports an unreachable, slow, or erroring venya core as 502", () => {
    for (const error of [new VenyaUnreachableError("ECONNREFUSED"), new VenyaTimeoutError(30_000), new VenyaApiError(500, "boom")]) {
      const http = venyaHttpException(error);
      expect(http.getStatus()).toBe(502);
      expect(http.getResponse()).toMatchObject({ code: "VENYA_UNAVAILABLE" });
    }
  });

  it("reports an unusable connection setting as 400", () => {
    expect(venyaHttpException(new VenyaConfigError("venya server URL must use https://")).getStatus()).toBe(400);
  });

  it("never produces a 401, whatever venya-side failure it is given", () => {
    const errors = [new VenyaSessionExpiredError(), new VenyaApiError(401, "Invalid or expired token"), new VenyaUnreachableError("x"), new VenyaTimeoutError(1), new VenyaAbortedError(), new VenyaConfigError("x")];
    expect(errors.map((error) => venyaHttpException(error).getStatus())).not.toContain(401);
  });

  it("writes the translated status and body to the response", () => {
    const json = jest.fn();
    const status = jest.fn().mockReturnValue({ json });
    const host = { switchToHttp: () => ({ getResponse: () => ({ status }) }) } as unknown as ArgumentsHost;

    new VenyaExceptionFilter().catch(new VenyaSessionExpiredError(), host);

    expect(status).toHaveBeenCalledWith(409);
    expect(json).toHaveBeenCalledWith(expect.objectContaining({ code: "VENYA_SESSION_EXPIRED" }));
  });
});
