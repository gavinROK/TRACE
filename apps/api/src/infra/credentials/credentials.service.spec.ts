import { BadRequestException, NotFoundException } from "@nestjs/common";
import { CredentialsService } from "./credentials.service";
import { decryptSecret, encryptSecret } from "./secret-cipher";

jest.mock("./secret-cipher");

describe("CredentialsService", () => {
  const prisma = {
    infraEnvironment: { findUnique: jest.fn() },
    infraDevice: { findFirst: jest.fn() },
    infraCredential: { create: jest.fn(), findMany: jest.fn(), findFirst: jest.fn(), findUnique: jest.fn(), delete: jest.fn(), update: jest.fn(), updateMany: jest.fn() },
  };
  const masterKeyStore = { getKey: jest.fn() };
  const routes = { routeFor: jest.fn(), adoptLegacyIdentity: jest.fn(), onDeviceCredentialEnrolled: jest.fn(), explainWithheld: jest.fn() };
  /** A direct SSH route whose host a person has accepted, unless a test says otherwise. */
  const route = (overrides: Record<string, unknown> = {}) => ({ id: "rt1", protocol: "SSH", provider: "DIRECT", credentialId: "c1", hostKeyFingerprint: "accepted-key", trustExpiresAt: null, ...overrides });
  const row = (overrides: Record<string, unknown> = {}) => ({ id: "c1", deviceId: "d1", encryptedPayload: "enc", iv: "iv", authTag: "tag", ...overrides });
  const service = new CredentialsService(prisma as never, masterKeyStore as never, routes as never);

  beforeEach(() => {
    jest.clearAllMocks();
    masterKeyStore.getKey.mockResolvedValue(Buffer.alloc(32));
    (encryptSecret as jest.Mock).mockReturnValue({ encryptedPayload: "enc", iv: "iv", authTag: "tag" });
  });

  describe("create", () => {
    it("rejects an unknown environment", async () => {
      prisma.infraEnvironment.findUnique.mockResolvedValue(null);

      await expect(
        service.create("env1", { label: "x", protocol: "SSH" as never, payload: {} }),
      ).rejects.toThrow(NotFoundException);
      expect(prisma.infraCredential.create).not.toHaveBeenCalled();
    });

    it("rejects a deviceId that belongs to a different environment", async () => {
      prisma.infraEnvironment.findUnique.mockResolvedValue({ id: "env1" });
      prisma.infraDevice.findFirst.mockResolvedValue(null);

      await expect(
        service.create("env1", { label: "x", protocol: "SSH" as never, deviceId: "d-other-env", payload: {} }),
      ).rejects.toThrow(BadRequestException);
    });

    it("encrypts the payload before storing it, never the plaintext", async () => {
      prisma.infraEnvironment.findUnique.mockResolvedValue({ id: "env1" });
      prisma.infraCredential.create.mockResolvedValue({
        id: "c1",
        environmentId: "env1",
        deviceId: null,
        label: "beelink-ssh",
        protocol: "SSH",
        createdAt: new Date(),
        updatedAt: new Date(),
      });

      await service.create("env1", { label: "beelink-ssh", protocol: "SSH" as never, payload: { password: "super-secret" } });

      expect(encryptSecret).toHaveBeenCalledWith({ password: "super-secret" }, Buffer.alloc(32));
      expect(prisma.infraCredential.create).toHaveBeenCalledWith({
        data: expect.objectContaining({ encryptedPayload: "enc", iv: "iv", authTag: "tag" }),
      });
      const call = prisma.infraCredential.create.mock.calls[0][0];
      expect(JSON.stringify(call)).not.toContain("super-secret");
    });
  });

  describe("getDecryptedForDevice — the credential the device's access route presents", () => {

    it("returns undefined when the route has no credential, or there is no route at all", async () => {
      routes.routeFor.mockResolvedValue(undefined);
      expect(await service.getDecryptedForDevice("env1", "d1", "SSH" as never)).toBeUndefined();
      routes.routeFor.mockResolvedValue(route({ credentialId: null }));
      expect(await service.getDecryptedForDevice("env1", "d1", "SSH" as never)).toBeUndefined();
      expect(prisma.infraCredential.findFirst).not.toHaveBeenCalled();
    });

    it("decrypts exactly the credential the route names — no lookup of its own — and says what scope it has", async () => {
      routes.routeFor.mockResolvedValue(route());
      prisma.infraCredential.findFirst.mockResolvedValue(row());
      (decryptSecret as jest.Mock).mockReturnValue({ username: "gavin" });

      const result = await service.getDecryptedForDevice("env1", "d1", "SSH" as never);

      expect(routes.routeFor).toHaveBeenCalledWith("env1", "d1", "SSH");
      expect(prisma.infraCredential.findFirst).toHaveBeenCalledWith({ where: { id: "c1", environmentId: "env1", protocol: "SSH" } });
      expect(result).toEqual({ id: "c1", scope: "device", protocol: "SSH", payload: { username: "gavin", hostKeyFingerprint: "accepted-key" }, routeId: "rt1", hostIdentity: "accepted-key" });

      prisma.infraCredential.findFirst.mockResolvedValue(row({ deviceId: null }));
      expect(await service.getDecryptedForDevice("env1", "d1", "SSH" as never)).toMatchObject({ scope: "environment" });
    });

    it("presents nothing on a route whose trust has expired", async () => {
      routes.routeFor.mockResolvedValue(route({ trustExpiresAt: new Date(Date.now() - 1000) }));
      expect(await service.getDecryptedForDevice("env1", "d1", "SSH" as never)).toBeUndefined();
      expect(prisma.infraCredential.findFirst).not.toHaveBeenCalled();

      routes.routeFor.mockResolvedValue(route({ trustExpiresAt: new Date(Date.now() + 60_000) }));
      prisma.infraCredential.findFirst.mockResolvedValue(row());
      (decryptSecret as jest.Mock).mockReturnValue({ username: "gavin" });
      expect(await service.getDecryptedForDevice("env1", "d1", "SSH" as never)).toBeDefined();
    });

    it("hands the connector the host identity recorded on the ROUTE — a shared credential carries a different one to each host", async () => {
      prisma.infraCredential.findFirst.mockResolvedValue(row({ deviceId: null }));
      (decryptSecret as jest.Mock).mockReturnValue({ username: "shared" });

      routes.routeFor.mockResolvedValue(route({ id: "rt-a", hostKeyFingerprint: "key-of-host-a" }));
      const forA = await service.getDecryptedForDevice("env1", "host-a", "SSH" as never);
      routes.routeFor.mockResolvedValue(route({ id: "rt-b", hostKeyFingerprint: "key-of-host-b" }));
      const forB = await service.getDecryptedForDevice("env1", "host-b", "SSH" as never);

      expect(forA).toMatchObject({ routeId: "rt-a", hostIdentity: "key-of-host-a", payload: { hostKeyFingerprint: "key-of-host-a" } });
      expect(forB).toMatchObject({ routeId: "rt-b", hostIdentity: "key-of-host-b", payload: { hostKeyFingerprint: "key-of-host-b" } });
    });

    it("drops a pin left inside a SHARED credential by an earlier version — it could be any host's — so that host waits for a person like any unidentified one", async () => {
      routes.routeFor.mockResolvedValue(route({ hostKeyFingerprint: null }));
      prisma.infraCredential.findFirst.mockResolvedValue(row({ deviceId: null }));
      (decryptSecret as jest.Mock).mockReturnValue({ username: "shared", hostKeyFingerprint: "key-of-whichever-host-was-first" });

      expect(await service.getDecryptedForDevice("env1", "d2", "SSH" as never)).toBeUndefined();
      expect(routes.adoptLegacyIdentity).not.toHaveBeenCalled();
    });

    it("adopts a pin left inside the device's OWN credential: it is unambiguous, so the identity is not lost on upgrade", async () => {
      routes.routeFor.mockResolvedValue(route({ hostKeyFingerprint: null }));
      prisma.infraCredential.findFirst.mockResolvedValue(row());
      (decryptSecret as jest.Mock).mockReturnValue({ username: "gavin", hostKeyFingerprint: "key-of-d1" });

      const result = await service.getDecryptedForDevice("env1", "d1", "SSH" as never);

      expect(routes.adoptLegacyIdentity).toHaveBeenCalledWith("rt1", "key-of-d1");
      expect(result).toMatchObject({ hostIdentity: "key-of-d1", payload: { hostKeyFingerprint: "key-of-d1" } });
    });
  });

  describe("a credential is presented only to an accepted identity (ADR 0011)", () => {
    it("presents nothing on a direct SSH route whose host nobody has accepted — its own credential or a shared one", async () => {
      (decryptSecret as jest.Mock).mockReturnValue({ username: "gavin", password: "pw" });
      for (const deviceId of ["d1", null]) {
        routes.routeFor.mockResolvedValue(route({ hostKeyFingerprint: null }));
        prisma.infraCredential.findFirst.mockResolvedValue(row({ deviceId }));

        expect(await service.getDecryptedForDevice("env1", "d1", "SSH" as never)).toBeUndefined();
      }
    });

    it("presents it once an identity is on the route, and hands the connector exactly that identity", async () => {
      routes.routeFor.mockResolvedValue(route({ hostKeyFingerprint: "accepted-key" }));
      prisma.infraCredential.findFirst.mockResolvedValue(row());
      (decryptSecret as jest.Mock).mockReturnValue({ username: "gavin", password: "pw" });

      expect(await service.getDecryptedForDevice("env1", "d1", "SSH" as never)).toMatchObject({ hostIdentity: "accepted-key", payload: { hostKeyFingerprint: "accepted-key" } });
    });

    it("does not apply where the far end cannot show an identity first (an API route) or a provider holds the session", async () => {
      (decryptSecret as jest.Mock).mockReturnValue({ tokenUser: "root@pam" });
      prisma.infraCredential.findFirst.mockResolvedValue(row({ protocol: "PROXMOX_API" }));
      routes.routeFor.mockResolvedValue(route({ protocol: "PROXMOX_API", hostKeyFingerprint: null }));
      expect(await service.getDecryptedForDevice("env1", "d1", "PROXMOX_API" as never)).toBeDefined();

      prisma.infraCredential.findFirst.mockResolvedValue(row({ protocol: "VENYA_AGENT", deviceId: null }));
      routes.routeFor.mockResolvedValue(route({ protocol: "VENYA_AGENT", provider: "VENYA", hostKeyFingerprint: null }));
      expect(await service.getDecryptedForDevice("env1", "d1", "VENYA_AGENT" as never)).toBeDefined();
    });
  });

  it("enrolling a credential for a device puts it on that device's routes; a shared one touches no route", async () => {
    prisma.infraEnvironment.findUnique.mockResolvedValue({ id: "env1" });
    prisma.infraDevice.findFirst.mockResolvedValue({ id: "d1" });
    prisma.infraCredential.create.mockResolvedValue({ id: "c9", label: "x", protocol: "SSH", deviceId: "d1", createdAt: new Date(), updatedAt: new Date() });

    await service.create("env1", { label: "x", protocol: "SSH" as never, deviceId: "d1", payload: { username: "u" } });
    expect(routes.onDeviceCredentialEnrolled).toHaveBeenCalledWith("d1", "SSH", "c9");

    routes.onDeviceCredentialEnrolled.mockClear();
    await service.create("env1", { label: "shared", protocol: "SSH" as never, payload: { username: "u" } });
    expect(routes.onDeviceCredentialEnrolled).not.toHaveBeenCalled();
  });

  describe("getDecryptedForEnvironment", () => {
    it("only ever selects the environment-wide (deviceId: null) credential", async () => {
      prisma.infraCredential.findFirst.mockResolvedValue({ id: "c7", encryptedPayload: "enc", iv: "iv", authTag: "tag" });
      (decryptSecret as jest.Mock).mockReturnValue({ serverUrl: "https://core", accessToken: "tok" });

      const result = await service.getDecryptedForEnvironment("env1", "VENYA_AGENT" as never);

      expect(prisma.infraCredential.findFirst).toHaveBeenCalledWith({
        where: { environmentId: "env1", protocol: "VENYA_AGENT", deviceId: null },
        orderBy: { createdAt: "desc" },
      });
      expect(result).toEqual({ id: "c7", scope: "environment", protocol: "VENYA_AGENT", payload: { serverUrl: "https://core", accessToken: "tok" } });
    });

    it("returns undefined when the environment has no such credential", async () => {
      prisma.infraCredential.findFirst.mockResolvedValue(null);

      expect(await service.getDecryptedForEnvironment("env1", "VENYA_AGENT" as never)).toBeUndefined();
    });
  });

  describe("updatePayloadField / readPayloadField", () => {
    it("re-encrypts one field of exactly the named row, keeping the rest of the payload", async () => {
      prisma.infraCredential.findUnique.mockResolvedValue({ id: "c1", encryptedPayload: "e1", iv: "i1", authTag: "t1" });
      (decryptSecret as jest.Mock).mockReturnValue({ serverUrl: "https://core", accessToken: "old-token", caCertPath: "/ca.pem" });
      (encryptSecret as jest.Mock).mockReturnValue({ encryptedPayload: "enc2", iv: "iv2", authTag: "tag2" });
      prisma.infraCredential.updateMany.mockResolvedValue({ count: 1 });

      expect(await service.updatePayloadField("c1", "accessToken", "new-token")).toBe(true);

      expect(prisma.infraCredential.findUnique).toHaveBeenCalledWith({ where: { id: "c1" } });
      expect(encryptSecret).toHaveBeenCalledWith({ serverUrl: "https://core", accessToken: "new-token", caCertPath: "/ca.pem" }, Buffer.alloc(32));
      expect(prisma.infraCredential.updateMany).toHaveBeenCalledWith({
        where: { id: "c1" },
        data: { encryptedPayload: "enc2", iv: "iv2", authTag: "tag2" },
      });
    });

    it("writes whatever value it is given — it never depends on what the row held before, so a missed write is repaired by the next", async () => {
      prisma.infraCredential.findUnique.mockResolvedValue({ id: "c1", encryptedPayload: "e1", iv: "i1", authTag: "t1" });
      (decryptSecret as jest.Mock).mockReturnValue({ accessToken: "token-from-three-rotations-ago" });
      (encryptSecret as jest.Mock).mockReturnValue({ encryptedPayload: "enc", iv: "iv", authTag: "tag" });
      prisma.infraCredential.updateMany.mockResolvedValue({ count: 1 });

      expect(await service.updatePayloadField("c1", "accessToken", "current-token")).toBe(true);
      expect(encryptSecret).toHaveBeenCalledWith({ accessToken: "current-token" }, Buffer.alloc(32));
    });

    it("reports a row that no longer exists instead of throwing", async () => {
      prisma.infraCredential.findUnique.mockResolvedValue(null);
      expect(await service.updatePayloadField("gone", "accessToken", "x")).toBe(false);

      prisma.infraCredential.findUnique.mockResolvedValue({ id: "c1", encryptedPayload: "e", iv: "i", authTag: "t" });
      (decryptSecret as jest.Mock).mockReturnValue({});
      (encryptSecret as jest.Mock).mockReturnValue({ encryptedPayload: "e", iv: "i", authTag: "t" });
      prisma.infraCredential.updateMany.mockResolvedValue({ count: 0 }); // deleted between read and write
      expect(await service.updatePayloadField("c1", "accessToken", "x")).toBe(false);
    });

    it("reads one field of one row, and nothing for a row that is gone", async () => {
      prisma.infraCredential.findUnique.mockResolvedValue({ id: "c1", encryptedPayload: "e", iv: "i", authTag: "t" });
      (decryptSecret as jest.Mock).mockReturnValue({ accessToken: "tok", serverUrl: "https://core" });
      expect(await service.readPayloadField("c1", "accessToken")).toBe("tok");

      prisma.infraCredential.findUnique.mockResolvedValue(null);
      expect(await service.readPayloadField("gone", "accessToken")).toBeUndefined();
    });
  });

  describe("managed credentials", () => {
    it("refuses to store a venya session through the ordinary credential path — only venya's own connect flow may", async () => {
      await expect(
        service.create("env1", { label: "sneaky", protocol: "VENYA_AGENT", payload: { serverUrl: "https://elsewhere", accessToken: "t" } } as never),
      ).rejects.toThrow(/Settings → venya/);
      expect(prisma.infraCredential.create).not.toHaveBeenCalled();
    });
  });

  describe("remove", () => {
    it("throws NotFoundException for a credential outside the environment", async () => {
      prisma.infraCredential.findFirst.mockResolvedValue(null);

      await expect(service.remove("env1", "missing")).rejects.toThrow(NotFoundException);
      expect(prisma.infraCredential.delete).not.toHaveBeenCalled();
    });

    it("deletes a credential that belongs to the environment", async () => {
      prisma.infraCredential.findFirst.mockResolvedValue({ id: "c1" });

      await service.remove("env1", "c1");

      expect(prisma.infraCredential.delete).toHaveBeenCalledWith({ where: { id: "c1" } });
    });
  });

  describe("listForEnvironment", () => {
    it("never includes a decrypted payload in the returned metadata", async () => {
      prisma.infraCredential.findMany.mockResolvedValue([
        {
          id: "c1",
          environmentId: "env1",
          deviceId: "d1",
          label: "beelink-ssh",
          protocol: "SSH",
          encryptedPayload: "enc",
          iv: "iv",
          authTag: "tag",
          createdAt: new Date(),
          updatedAt: new Date(),
        },
      ]);

      const result = await service.listForEnvironment("env1");

      expect(result).toEqual([
        expect.objectContaining({ id: "c1", label: "beelink-ssh", protocol: "SSH" }),
      ]);
      expect(result[0]).not.toHaveProperty("encryptedPayload");
      expect(result[0]).not.toHaveProperty("iv");
      expect(result[0]).not.toHaveProperty("authTag");
    });
  });
});
