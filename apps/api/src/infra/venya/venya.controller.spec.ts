import { BadRequestException, ForbiddenException } from "@nestjs/common";
import { MCP_ACTOR } from "../auth/mcp-actor";
import type { InfraAuthenticatedRequest } from "../auth/trace-access.guard";
import { VenyaSessionExpiredError } from "../connectors/venya/venya-client";
import { VenyaController } from "./venya.controller";

const ENV = "env-1";
const human = { actor: "user:1" } as InfraAuthenticatedRequest;
const mcp = { actor: MCP_ACTOR } as InfraAuthenticatedRequest;

describe("VenyaController", () => {
  const venya = { status: jest.fn(), listSecrets: jest.fn(), connect: jest.fn(), sync: jest.fn(), disconnect: jest.fn() };
  const controller = new VenyaController(venya as never);

  beforeEach(() => jest.resetAllMocks());

  describe("an AI/MCP actor", () => {
    it("can never connect, sync, or disconnect venya — the service is not even called", () => {
      expect(() => controller.connect(mcp, ENV, { useLocalCliSession: true })).toThrow(ForbiddenException);
      expect(() => controller.sync(mcp, ENV)).toThrow(ForbiddenException);
      expect(() => controller.disconnect(mcp, ENV)).toThrow(ForbiddenException);

      expect(venya.connect).not.toHaveBeenCalled();
      expect(venya.sync).not.toHaveBeenCalled();
      expect(venya.disconnect).not.toHaveBeenCalled();
    });

    it("may read status and secret metadata", async () => {
      venya.status.mockResolvedValue({ state: "active" });
      venya.listSecrets.mockResolvedValue([{ id: 7, key: "web3-ssh" }]);

      expect(await controller.status(ENV)).toEqual({ state: "active" });
      expect(await controller.secrets(ENV)).toEqual({ secrets: [{ id: 7, key: "web3-ssh" }] });
    });
  });

  describe("connect", () => {
    it("adopts the local CLI session when asked — no token in the request", async () => {
      venya.connect.mockResolvedValue({ state: "active" });

      await controller.connect(human, ENV, { useLocalCliSession: true });

      expect(venya.connect).toHaveBeenCalledWith(ENV, "user:1", { source: "local-cli", caCertPath: undefined });
    });

    it("accepts an explicit server URL + token", async () => {
      venya.connect.mockResolvedValue({ state: "active" });

      await controller.connect(human, ENV, { serverUrl: "https://core", accessToken: "tok", caCertPath: "/ca.crt" });

      expect(venya.connect).toHaveBeenCalledWith(ENV, "user:1", { source: "token", serverUrl: "https://core", accessToken: "tok", caCertPath: "/ca.crt" });
    });

    it("rejects a request that supplies neither", () => {
      expect(() => controller.connect(human, ENV, { serverUrl: "https://core" })).toThrow(BadRequestException);
      expect(venya.connect).not.toHaveBeenCalled();
    });
  });

  it("passes errors straight through — venya-side failures are translated once, app-wide, by VenyaExceptionFilter", async () => {
    const expired = new VenyaSessionExpiredError();
    venya.sync.mockRejectedValue(expired);

    await expect(controller.sync(human, ENV)).rejects.toBe(expired);
  });
});
