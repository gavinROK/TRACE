import { ConflictException } from "@nestjs/common";
import { InfraManagementProtocol, InfraOnlineState } from "@prisma/client";
import { VenyaSessionExpiredError, VenyaUnreachableError } from "../connectors/venya/venya-client";
import { VenyaService } from "./venya.service";

const ENV = "env-1";
const ACTOR = "user:1";

const executor = (id: string, overrides: Record<string, unknown> = {}) => ({
  id,
  hostname: id,
  online: true,
  last_heartbeat: "2026-11-28T00:00:00Z",
  status: "active",
  version: "0.1.0",
  ...overrides,
});
const venyaDevice = (id: string) => ({ id: `dev-${id}`, name: id, ipAddresses: [id], managementProtocols: ["VENYA_AGENT"] });
const envCredential = (id = "cred-old") => ({ id, protocol: "VENYA_AGENT", deviceId: null });
const online = { onlineState: InfraOnlineState.ONLINE, checkedAt: new Date(), metricsCollected: 0 };
const offline = { onlineState: InfraOnlineState.OFFLINE, checkedAt: new Date(), metricsCollected: 0 };

describe("VenyaService", () => {
  const prisma = { infraDevice: { update: jest.fn(), updateMany: jest.fn() } };
  const devices = { list: jest.fn(), create: jest.fn(), markEnrolled: jest.fn() };
  const credentials = {
    listForEnvironment: jest.fn(),
    create: jest.fn(),
    remove: jest.fn(),
    getDecryptedForEnvironment: jest.fn(),
  };
  const polling = { pollDevice: jest.fn() };
  const client = { listExecutors: jest.fn(), listSecrets: jest.fn(), getAccessToken: jest.fn(), getServerUrl: jest.fn() };
  const sessions = { clientFor: jest.fn(), bind: jest.fn(), forget: jest.fn(), flush: jest.fn() };
  const localSession = { read: jest.fn(), resolveCaCert: jest.fn() };
  const auditLog = { record: jest.fn() };

  const service = new VenyaService(
    prisma as never,
    devices as never,
    credentials as never,
    polling as never,
    sessions as never,
    localSession as never,
    auditLog as never,
  );

  const storedSession = (accessToken = "tok") =>
    credentials.getDecryptedForEnvironment.mockResolvedValue({
      id: "cred-stored",
      protocol: "VENYA_AGENT",
      payload: { serverUrl: "https://core", accessToken },
    });

  beforeEach(() => {
    jest.resetAllMocks();
    sessions.clientFor.mockReturnValue(client);
    sessions.flush.mockResolvedValue(undefined);
    localSession.resolveCaCert.mockImplementation((explicit?: string) => explicit);
    client.getAccessToken.mockReturnValue("tok");
    client.getServerUrl.mockReturnValue("https://core");
    client.listExecutors.mockResolvedValue([]);
    credentials.listForEnvironment.mockResolvedValue([]);
    credentials.create.mockResolvedValue({ id: "cred-new" });
    devices.list.mockResolvedValue([]);
    devices.create.mockImplementation((_env: string, dto: { name: string }) => Promise.resolve({ id: `dev-${dto.name}` }));
    polling.pollDevice.mockResolvedValue(online);
  });

  describe("connect", () => {
    it("proves the session works, stores it once at environment level, then imports and enrolls what answers ONLINE", async () => {
      client.listExecutors.mockResolvedValue([executor("web-1"), executor("web-2")]);
      credentials.listForEnvironment.mockResolvedValue([envCredential("cred-old"), { id: "ssh-1", protocol: "SSH", deviceId: "d9" }]);

      const result = await service.connect(ENV, ACTOR, { source: "token", serverUrl: "https://core/", accessToken: "tok" });

      expect(sessions.clientFor).toHaveBeenCalledWith({ serverUrl: "https://core/", accessToken: "tok", caCertPath: undefined });
      // exactly one credential, environment-level (no deviceId), holding the live token
      expect(credentials.create).toHaveBeenCalledTimes(1);
      expect(credentials.create).toHaveBeenCalledWith(
        ENV,
        { label: "venya core session", protocol: InfraManagementProtocol.VENYA_AGENT, payload: { serverUrl: "https://core", accessToken: "tok" } },
        { managed: true },
      );
      // From here on the session IS that row: the registry keeps it current.
      expect(sessions.bind).toHaveBeenCalledWith(expect.objectContaining({ accessToken: "tok" }), "cred-new", "tok");
      expect(sessions.forget).toHaveBeenCalledWith({ credentialId: "cred-old" });
      // the previous venya session is replaced; unrelated credentials are untouched
      expect(credentials.remove).toHaveBeenCalledTimes(1);
      expect(credentials.remove).toHaveBeenCalledWith(ENV, "cred-old");

      expect(result).toMatchObject({
        state: "active",
        serverUrl: "https://core",
        inventory: { discovered: 2, imported: ["web-1", "web-2"], enrolled: ["web-1", "web-2"], notOnline: [] },
      });
      expect(prisma.infraDevice.update).toHaveBeenCalledWith({ where: { id: "dev-web-1" }, data: { discoverySource: "discovery:venya" } });
      expect(devices.markEnrolled).toHaveBeenCalledTimes(2);
    });

    it("stores the new session before discarding the old one", async () => {
      credentials.listForEnvironment.mockResolvedValue([envCredential("cred-old")]);
      const order: string[] = [];
      credentials.create.mockImplementation(() => {
        order.push("create");
        return Promise.resolve({ id: "cred-new" });
      });
      credentials.remove.mockImplementation(() => {
        order.push("remove");
        return Promise.resolve();
      });

      await service.connect(ENV, ACTOR, { source: "token", serverUrl: "https://core", accessToken: "tok" });

      expect(order).toEqual(["create", "remove"]);
    });

    it("adopts the local venya CLI session without a token ever appearing in the request", async () => {
      localSession.read.mockReturnValue({ serverUrl: "https://core", accessToken: "cli-token", caCertPath: "/ca.crt", configPath: "/cfg" });
      client.getAccessToken.mockReturnValue("cli-token");

      await service.connect(ENV, ACTOR, { source: "local-cli" });

      expect(sessions.clientFor).toHaveBeenCalledWith({ serverUrl: "https://core", accessToken: "cli-token", caCertPath: "/ca.crt" });
      expect(credentials.create).toHaveBeenCalledWith(
        ENV,
        expect.objectContaining({ payload: { serverUrl: "https://core", accessToken: "cli-token", caCertPath: "/ca.crt" } }),
        { managed: true },
      );
    });

    it("verifies a hand-entered core against the CA the reader resolves — explicit path, else venya's usual locations", async () => {
      localSession.resolveCaCert.mockReturnValue("/Users/op/.config/venya-ca.crt");

      await service.connect(ENV, ACTOR, { source: "token", serverUrl: "https://core", accessToken: "tok" });

      expect(localSession.resolveCaCert).toHaveBeenCalledWith(undefined);
      expect(sessions.clientFor).toHaveBeenCalledWith({ serverUrl: "https://core", accessToken: "tok", caCertPath: "/Users/op/.config/venya-ca.crt" });
      expect(credentials.create).toHaveBeenCalledWith(
        ENV,
        expect.objectContaining({ payload: { serverUrl: "https://core", accessToken: "tok", caCertPath: "/Users/op/.config/venya-ca.crt" } }),
        { managed: true },
      );
    });

    it("stores nothing when the session doesn't work, and audits the failure", async () => {
      client.listExecutors.mockRejectedValue(new VenyaSessionExpiredError());

      await expect(service.connect(ENV, ACTOR, { source: "token", serverUrl: "https://core", accessToken: "dead" })).rejects.toBeInstanceOf(
        VenyaSessionExpiredError,
      );

      expect(credentials.create).not.toHaveBeenCalled();
      expect(credentials.remove).not.toHaveBeenCalled();
      expect(devices.create).not.toHaveBeenCalled();
      expect(auditLog.record).toHaveBeenCalledWith(expect.objectContaining({ action: "venya.session.connect", outcome: "error" }));
    });

    it("never writes the session token into the audit trail", async () => {
      client.listExecutors.mockResolvedValue([executor("web-1")]);
      client.getAccessToken.mockReturnValue("super-secret-token");

      await service.connect(ENV, ACTOR, { source: "token", serverUrl: "https://core", accessToken: "super-secret-token" });

      expect(JSON.stringify(auditLog.record.mock.calls)).not.toContain("super-secret-token");
    });

    it("hands the stored row to the registry with the token it was written with, so a renewal during the write is caught there", async () => {
      client.getAccessToken.mockReturnValue("tok1");

      await service.connect(ENV, ACTOR, { source: "token", serverUrl: "https://core", accessToken: "tok1" });

      expect(sessions.bind).toHaveBeenCalledWith(expect.objectContaining({ serverUrl: "https://core", accessToken: "tok1" }), "cred-new", "tok1");
      expect(sessions.flush).toHaveBeenCalled();
    });

    it("reports a sync failure as a sync failure once the session is stored — never as a failure to connect", async () => {
      devices.list.mockRejectedValue(new Error("inventory database unavailable"));

      const result = await service.connect(ENV, ACTOR, { source: "token", serverUrl: "https://core", accessToken: "tok" });

      expect(result).toMatchObject({ state: "active", inventory: null });
      expect(result.inventoryError).toMatch(/connected, but its executors could not be synced/);
      expect(credentials.create).toHaveBeenCalledTimes(1);
      expect(auditLog.record).toHaveBeenCalledWith(expect.objectContaining({ action: "venya.session.connect", outcome: "success" }));
      expect(auditLog.record).toHaveBeenCalledWith(expect.objectContaining({ action: "venya.inventory.sync", outcome: "error" }));
      expect(auditLog.record).not.toHaveBeenCalledWith(expect.objectContaining({ action: "venya.session.connect", outcome: "error" }));
    });

    it("trims a pasted token", async () => {
      await service.connect(ENV, ACTOR, { source: "token", serverUrl: "https://core", accessToken: "  tok\n" });

      expect(sessions.clientFor).toHaveBeenCalledWith(expect.objectContaining({ accessToken: "tok" }));
    });
  });

  describe("sync", () => {
    it("refuses when venya isn't connected", async () => {
      credentials.getDecryptedForEnvironment.mockResolvedValue(undefined);

      await expect(service.sync(ENV, ACTOR)).rejects.toBeInstanceOf(ConflictException);
    });

    it("imports only executors venya considers active, never touches a same-named non-venya device, and enrolls only what probes ONLINE", async () => {
      storedSession();
      client.listExecutors.mockResolvedValue([
        executor("new-online"),
        executor("new-offline"),
        executor("already-here"),
        executor("name-clash"),
        executor("revoked-one", { status: "revoked" }),
        executor("never-enrolled", { status: "inactive" }),
        executor("probe-throws"),
      ]);
      devices.list.mockResolvedValue([
        venyaDevice("already-here"),
        { id: "ssh-box", name: "name-clash", ipAddresses: ["10.0.0.9"], managementProtocols: ["SSH"] },
      ]);
      polling.pollDevice.mockImplementation((_env: string, deviceId: string) => {
        if (deviceId === "dev-new-offline") return Promise.resolve(offline);
        if (deviceId === "dev-probe-throws") return Promise.reject(new Error("boom"));
        return Promise.resolve(online);
      });

      const result = await service.sync(ENV, ACTOR);

      expect(result).toEqual({
        discovered: 7,
        imported: ["new-online", "new-offline", "probe-throws"],
        alreadyPresent: ["already-here"],
        enrolled: ["new-online", "already-here"],
        notOnline: ["new-offline", "probe-throws"],
        skipped: [
          { executorId: "revoked-one", reason: "revoked" },
          { executorId: "never-enrolled", reason: "inactive" },
        ],
        conflicts: ["name-clash"],
        failed: [],
        noLongerActive: [],
      });
      // Only venya sync may create a venya device.
      for (const call of devices.create.mock.calls) expect(call[2]).toEqual({ managedBy: "venya-sync" });
      expect(devices.create).toHaveBeenCalledTimes(3);
      expect(devices.create).not.toHaveBeenCalledWith(ENV, expect.objectContaining({ name: "name-clash" }));
      expect(polling.pollDevice).not.toHaveBeenCalledWith(ENV, "ssh-box");
      expect(devices.markEnrolled).toHaveBeenCalledTimes(2);
      expect(auditLog.record).toHaveBeenCalledWith(expect.objectContaining({ action: "venya.inventory.sync", outcome: "success" }));
    });
  });

  describe("sync — robustness", () => {
    it("keeps importing when one executor fails, and reports which one", async () => {
      storedSession();
      client.listExecutors.mockResolvedValue([executor("breaks"), executor("fine")]);
      devices.create.mockImplementation((_env: string, dto: { name: string }) =>
        dto.name === "breaks" ? Promise.reject(new Error("unique constraint")) : Promise.resolve({ id: `dev-${dto.name}` }),
      );

      const result = await service.sync(ENV, ACTOR);

      expect(result.imported).toEqual(["fine"]);
      expect(result.failed).toEqual([{ executorId: "breaks", reason: "unique constraint" }]);
      expect(result.enrolled).toEqual(["fine"]);
    });

    it("refuses an executor id that isn't fit to be a device name", async () => {
      storedSession();
      client.listExecutors.mockResolvedValue([executor("ok-1"), executor("../../etc/passwd"), executor("has space"), executor("x".repeat(300))]);

      const result = await service.sync(ENV, ACTOR);

      expect(result.imported).toEqual(["ok-1"]);
      expect(result.skipped.map((entry) => entry.reason)).toEqual(Array(3).fill("its id cannot be used as a device name"));
      expect(devices.create).toHaveBeenCalledTimes(1);
    });

    it("finds a venya device by the executor it stands for, even after it was renamed", async () => {
      storedSession();
      client.listExecutors.mockResolvedValue([executor("web-1")]);
      devices.list.mockResolvedValue([{ id: "dev-renamed", name: "rack 2 — web", ipAddresses: ["web-1"], managementProtocols: ["VENYA_AGENT"] }]);

      const result = await service.sync(ENV, ACTOR);

      expect(result.alreadyPresent).toEqual(["web-1"]);
      expect(devices.create).not.toHaveBeenCalled();
    });

    it("re-probes a venya device whose executor venya no longer lists as active, and says so", async () => {
      storedSession();
      client.listExecutors.mockResolvedValue([executor("gone-bad", { status: "revoked" })]);
      devices.list.mockResolvedValue([venyaDevice("gone-bad"), venyaDevice("vanished")]);

      const result = await service.sync(ENV, ACTOR);

      expect(result.noLongerActive).toEqual(["gone-bad", "vanished"]);
      expect(polling.pollDevice).toHaveBeenCalledWith(ENV, "dev-gone-bad");
      expect(polling.pollDevice).toHaveBeenCalledWith(ENV, "dev-vanished");
      expect(devices.markEnrolled).not.toHaveBeenCalled();
    });
  });

  describe("status", () => {
    it("reports not_connected without contacting venya", async () => {
      credentials.getDecryptedForEnvironment.mockResolvedValue(undefined);

      expect(await service.status(ENV)).toEqual({ state: "not_connected" });
      expect(sessions.clientFor).not.toHaveBeenCalled();
    });

    it("reports active with each executor and the TRACE device that mirrors it", async () => {
      storedSession();
      client.listExecutors.mockResolvedValue([executor("web-1"), executor("web-2", { online: false })]);
      devices.list.mockResolvedValue([venyaDevice("web-1")]);

      const status = await service.status(ENV);

      expect(status.state).toBe("active");
      expect(status.serverUrl).toBe("https://core");
      expect(status.executors).toEqual([
        expect.objectContaining({ id: "web-1", online: true, deviceId: "dev-web-1" }),
        expect.objectContaining({ id: "web-2", online: false, deviceId: null }),
      ]);
      expect(JSON.stringify(status)).not.toContain("tok");
    });

    it("answers 'expired' (not an error) when the human-authorized session has ended", async () => {
      storedSession();
      sessions.clientFor.mockImplementation(() => {
        throw new VenyaSessionExpiredError();
      });

      const status = await service.status(ENV);

      expect(status.state).toBe("expired");
      expect(status.detail).toContain("re-authenticate");
    });

    it("answers 'unreachable' when the venya core can't be contacted", async () => {
      storedSession();
      client.listExecutors.mockRejectedValue(new VenyaUnreachableError("ECONNREFUSED"));

      expect((await service.status(ENV)).state).toBe("unreachable");
    });

    it("does not dress up a failure inside TRACE as a venya problem", async () => {
      storedSession();
      devices.list.mockRejectedValue(new Error("PrismaClientKnownRequestError: connection refused at db:5432"));

      await expect(service.status(ENV)).rejects.toThrow(/PrismaClient/);
    });

    it("identifies the stored session by its credential row", async () => {
      storedSession();

      await service.status(ENV);

      expect(sessions.clientFor).toHaveBeenCalledWith(expect.objectContaining({ credentialId: "cred-stored" }));
    });
  });

  describe("listSecrets", () => {
    it("returns venya's secret metadata", async () => {
      storedSession();
      client.listSecrets.mockResolvedValue([{ id: 7, key: "web3-ssh", purpose: "ssh_login" }]);

      expect(await service.listSecrets(ENV)).toEqual([{ id: 7, key: "web3-ssh", purpose: "ssh_login" }]);
    });
  });

  describe("disconnect", () => {
    it("forgets the live session, removes only the environment-level venya credential, and stops showing a state TRACE can no longer know", async () => {
      credentials.listForEnvironment.mockResolvedValue([
        envCredential("venya-env"),
        { id: "ssh-1", protocol: "SSH", deviceId: null },
        { id: "venya-device-level", protocol: "VENYA_AGENT", deviceId: "d1" },
      ]);

      const result = await service.disconnect(ENV, ACTOR);

      expect(result).toEqual({ disconnected: true });
      expect(sessions.forget).toHaveBeenCalledWith({ credentialId: "venya-env" });
      expect(credentials.remove).toHaveBeenCalledTimes(1);
      expect(credentials.remove).toHaveBeenCalledWith(ENV, "venya-env");
      expect(prisma.infraDevice.updateMany).toHaveBeenCalledWith({
        where: { environmentId: ENV, managementProtocols: { has: InfraManagementProtocol.VENYA_AGENT } },
        data: { onlineState: InfraOnlineState.UNKNOWN },
      });
      expect(auditLog.record).toHaveBeenCalledWith(expect.objectContaining({ action: "venya.session.disconnect" }));
    });

    it("is a harmless no-op when nothing is connected", async () => {
      expect(await service.disconnect(ENV, ACTOR)).toEqual({ disconnected: false });
      expect(credentials.remove).not.toHaveBeenCalled();
    });
  });
});
