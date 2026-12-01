import { BadRequestException, NotFoundException } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { AccessRoutesService } from "./access-routes.service";

/** An in-memory stand-in for the three tables the service touches —
 * enough query shape to run the real reconciliation logic against. */
function memoryStore() {
  const devices: Record<string, unknown>[] = [];
  const credentials: Record<string, unknown>[] = [];
  const routes: Record<string, unknown>[] = [];
  let seq = 0;
  const matches = (row: Record<string, unknown>, where: Record<string, unknown>) =>
    Object.entries(where).every(([key, value]) => {
      if (value && typeof value === "object" && "not" in (value as object)) return row[key] !== (value as { not: unknown }).not;
      return (row[key] ?? null) === (value ?? null);
    });
  const prisma = {
    infraDevice: { findFirst: jest.fn(async ({ where }: { where: Record<string, unknown> }) => devices.find((row) => matches(row, where)) ?? null) },
    infraCredential: {
      findFirst: jest.fn(async ({ where }: { where: Record<string, unknown> }) => {
        const found = credentials.filter((row) => matches(row, where)).sort((a, b) => (b.createdAt as number) - (a.createdAt as number));
        return found[0] ?? null;
      }),
      findUnique: jest.fn(async ({ where }: { where: { id: string } }) => credentials.find((row) => row.id === where.id) ?? null),
    },
    infraAccessRoute: {
      findUnique: jest.fn(async ({ where }: { where: { deviceId_protocol_provider?: Record<string, unknown>; id?: string } }) =>
        routes.find((row) => (where.id ? row.id === where.id : matches(row, where.deviceId_protocol_provider ?? {}))) ?? null,
      ),
      findFirst: jest.fn(async ({ where }: { where: Record<string, unknown> }) => routes.find((row) => matches(row, where)) ?? null),
      findMany: jest.fn(async ({ where }: { where: Record<string, unknown> }) => routes.filter((row) => matches(row, where)).map((row) => ({ ...row, credential: credentials.find((c) => c.id === row.credentialId) ?? null }))),
      create: jest.fn(async ({ data }: { data: Record<string, unknown> }) => {
        const row = { id: `rt${++seq}`, hostKeyFingerprint: null, hostKeyPinnedAt: null, hostKeyVerifiedBy: null, credentialWithheldAt: null, credentialAssignedBy: null, priority: 100, origin: "derived", createdAt: seq, ...data };
        routes.push(row);
        return row;
      }),
      update: jest.fn(async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => Object.assign(routes.find((row) => row.id === where.id) as object, data)),
      updateMany: jest.fn(async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
        const hit = routes.filter((row) => matches(row, where));
        hit.forEach((row) => Object.assign(row, data));
        return { count: hit.length };
      }),
    },
  };
  return {
    prisma,
    routes,
    credentials,
    device: (row: Record<string, unknown>) => {
      const device = { environmentId: "env1", managementPort: null, managementProtocols: ["SSH"], ...row };
      devices.push(device);
      return device as Record<string, unknown>;
    },
    credential: (row: Record<string, unknown>) => {
      const credential = { environmentId: "env1", protocol: "SSH", deviceId: null, label: String(row.id), createdAt: ++seq, ...row };
      credentials.push(credential);
      return credential;
    },
    /** What `onDelete: SetNull` does when a credential row is deleted. */
    deleteCredential: (id: string) => {
      credentials.splice(credentials.findIndex((row) => row.id === id), 1);
      routes.filter((row) => row.credentialId === id).forEach((row) => (row.credentialId = null));
    },
  };
}

describe("AccessRoutesService", () => {
  let store: ReturnType<typeof memoryStore>;
  let service: AccessRoutesService;
  const routeFor = (deviceId = "d1", protocol = "SSH") => service.routeFor("env1", deviceId, protocol as never);

  beforeEach(() => {
    store = memoryStore();
    service = new AccessRoutesService(store.prisma as never);
  });

  describe("deriving a route", () => {
    it("derives one from the device record the first time, and keeps it", async () => {
      store.device({ id: "d1", ipAddresses: ["10.0.0.5", "10.0.0.6"], managementPort: 2222 });
      store.credential({ id: "own", deviceId: "d1" });

      const route = await routeFor();

      expect(route).toMatchObject({ environmentId: "env1", deviceId: "d1", protocol: "SSH", provider: "DIRECT", endpoint: "10.0.0.5", port: 2222, credentialId: "own" });
      expect((await routeFor())?.id).toBe(route?.id);
      expect(store.routes).toHaveLength(1);
    });

    it("routes an executor device through venya, to the executor id", async () => {
      store.device({ id: "ex", ipAddresses: ["exec-1"], managementProtocols: ["VENYA_AGENT"] });
      store.credential({ id: "venya-session", protocol: "VENYA_AGENT" });
      expect(await routeFor("ex", "VENYA_AGENT")).toMatchObject({ provider: "VENYA", endpoint: "exec-1", credentialId: "venya-session" });
    });

    it("has nothing to offer a device with no address, or one from another environment", async () => {
      store.device({ id: "d1", ipAddresses: [] });
      store.device({ id: "d2", ipAddresses: ["10.9.9.9"], environmentId: "env2" });
      expect(await routeFor("d1")).toBeUndefined();
      expect(await routeFor("d2")).toBeUndefined();
      expect(store.routes).toHaveLength(0);
    });

    it("survives two requests deriving the same route at once", async () => {
      store.device({ id: "d1", ipAddresses: ["10.0.0.5"] });
      store.prisma.infraAccessRoute.create.mockImplementationOnce(async () => {
        store.routes.push({ id: "winner", deviceId: "d1", protocol: "SSH", provider: "DIRECT", endpoint: "10.0.0.5", port: null, credentialId: null, credentialWithheldAt: null, credentialAssignedBy: null, hostKeyFingerprint: null });
        throw new Prisma.PrismaClientKnownRequestError("unique", { code: "P2002", clientVersion: "test" });
      });
      expect((await routeFor())?.id).toBe("winner");
    });
  });

  describe("which credential a route presents", () => {
    beforeEach(() => store.device({ id: "d1", ipAddresses: ["10.0.0.5"] }));

    it("prefers the device's own credential over one shared by the environment", async () => {
      store.credential({ id: "shared" });
      store.credential({ id: "own", deviceId: "d1" });
      expect((await routeFor())?.credentialId).toBe("own");
    });

    it("uses the shared credential when the device has none of its own, and switches when one is enrolled", async () => {
      store.credential({ id: "shared" });
      expect((await routeFor())?.credentialId).toBe("shared");

      store.credential({ id: "own", deviceId: "d1" });
      expect((await routeFor())?.credentialId).toBe("own");
    });

    it("derives again when its credential is deleted", async () => {
      store.credential({ id: "shared" });
      store.credential({ id: "own", deviceId: "d1" });
      await routeFor();

      store.deleteCredential("own");
      expect((await routeFor())?.credentialId).toBe("shared");
      store.deleteCredential("shared");
      expect((await routeFor())?.credentialId).toBeNull();
    });

    it("keeps a credential a person assigned by hand, even when the device has its own", async () => {
      store.credential({ id: "shared" });
      store.credential({ id: "own", deviceId: "d1" });
      const route = await routeFor();

      await service.assignCredential("env1", "d1", String(route?.id), "shared", "user:u1");

      expect(await routeFor()).toMatchObject({ credentialId: "shared", credentialAssignedBy: "user:u1" });
    });

    it("...until a credential is enrolled for the device afterwards: the newer deliberate act wins", async () => {
      store.credential({ id: "shared" });
      const route = await routeFor();
      await service.assignCredential("env1", "d1", String(route?.id), "shared", "user:u1");

      await service.onDeviceCredentialEnrolled("d1", "SSH" as never, "new-own");

      expect(store.routes[0]).toMatchObject({ credentialId: "new-own", credentialAssignedBy: null });
    });

    it("refuses to assign a credential from another environment, for another protocol, or enrolled for another device", async () => {
      store.credential({ id: "foreign", environmentId: "env2" });
      store.credential({ id: "snmp", protocol: "SNMP_V3" });
      store.credential({ id: "other-device", deviceId: "d9" });
      const route = String((await routeFor())?.id);

      await expect(service.assignCredential("env1", "d1", route, "foreign", "user:u1")).rejects.toThrow(NotFoundException);
      await expect(service.assignCredential("env1", "d1", route, "snmp", "user:u1")).rejects.toThrow(BadRequestException);
      await expect(service.assignCredential("env1", "d1", route, "other-device", "user:u1")).rejects.toThrow(/different device/);
      await expect(service.assignCredential("env1", "d-other", route, "snmp", "user:u1")).rejects.toThrow(NotFoundException);
    });
  });

  describe("when a device's address changes", () => {
    const moveTo = (address: string, port: number | null = null) => Object.assign(device, { ipAddresses: [address], managementPort: port });
    let device: Record<string, unknown>;
    beforeEach(() => {
      device = store.device({ id: "d1", ipAddresses: ["10.0.0.5"] });
    });

    it("WITHHOLDS a shared credential if the host was never identified — nothing shows the new address is the same machine", async () => {
      store.credential({ id: "shared" });
      await routeFor();

      moveTo("203.0.113.66");
      const route = await routeFor();

      expect(route).toMatchObject({ endpoint: "203.0.113.66", credentialId: null });
      expect(route?.credentialWithheldAt).toBeInstanceOf(Date);
      // ...and it stays withheld: it is not quietly derived again on the next use.
      expect((await routeFor())?.credentialId).toBeNull();
      expect(await service.explainWithheld("env1", "d1", "SSH" as never)).toMatch(/taken off the route/);
    });

    it("the same for a port change alone", async () => {
      store.credential({ id: "shared" });
      await routeFor();
      moveTo("10.0.0.5", 2222);
      expect(await routeFor()).toMatchObject({ port: 2222, credentialId: null });
    });

    it("FOLLOWS when the host has a recorded identity: the identity check is what refuses a different machine", async () => {
      store.credential({ id: "shared" });
      const route = await routeFor();
      await service.acceptSeenIdentity(String(route?.id), "host-key-A", "user:1");

      moveTo("10.0.0.99");

      expect(await routeFor()).toMatchObject({ endpoint: "10.0.0.99", credentialId: "shared", hostKeyFingerprint: "host-key-A", credentialWithheldAt: null });
    });

    it("follows with the device's OWN credential: it was enrolled for this device, wherever the device is", async () => {
      store.credential({ id: "own", deviceId: "d1" });
      await routeFor();
      moveTo("10.0.0.99");
      expect(await routeFor()).toMatchObject({ endpoint: "10.0.0.99", credentialId: "own" });
    });

    it("is undone by a person assigning a credential, or by enrolling one for the device", async () => {
      store.credential({ id: "shared" });
      await routeFor();
      moveTo("10.0.0.99");
      const withheld = await routeFor();

      await service.assignCredential("env1", "d1", String(withheld?.id), "shared", "user:u1");
      expect(await routeFor()).toMatchObject({ credentialId: "shared", credentialWithheldAt: null });
      // The credential is back on the route; who would receive it is still for a person to accept.
      expect(await service.explainWithheld("env1", "d1", "SSH" as never)).toMatch(/Nobody has accepted the identity of the host at 10\.0\.0\.99/);

      moveTo("10.0.0.100"); // moved again, still never identified: withheld again
      expect((await routeFor())?.credentialId).toBeNull();
      store.credential({ id: "own", deviceId: "d1" });
      expect(await routeFor()).toMatchObject({ credentialId: "own", credentialWithheldAt: null });
    });

    it("never withholds a provider-carried route: an executor is not an address someone typed", async () => {
      const executor = store.device({ id: "ex", ipAddresses: ["exec-1"], managementProtocols: ["VENYA_AGENT"] });
      store.credential({ id: "venya-session", protocol: "VENYA_AGENT" });
      await routeFor("ex", "VENYA_AGENT");
      Object.assign(executor, { ipAddresses: ["exec-renamed"] });
      expect(await routeFor("ex", "VENYA_AGENT")).toMatchObject({ endpoint: "exec-renamed", credentialId: "venya-session" });
    });
  });

  describe("host identity", () => {
    beforeEach(() => {
      store.device({ id: "d1", ipAddresses: ["10.0.0.5"] });
      store.device({ id: "d2", ipAddresses: ["10.0.0.6"] });
      store.credential({ id: "shared" });
    });

    it("belongs to the route: two hosts sharing one credential each keep their own", async () => {
      const a = await routeFor("d1");
      const b = await routeFor("d2");

      expect(await service.acceptSeenIdentity(String(a?.id), "key-A", "user:1")).toBe(true);
      expect(await service.acceptSeenIdentity(String(b?.id), "key-B", "user:1")).toBe(true);

      expect(await routeFor("d1")).toMatchObject({ credentialId: "shared", hostKeyFingerprint: "key-A" });
      expect(await routeFor("d2")).toMatchObject({ credentialId: "shared", hostKeyFingerprint: "key-B" });
    });

    it("is never replaced once recorded", async () => {
      const route = await routeFor();
      await service.acceptSeenIdentity(String(route?.id), "key-A", "user:1");
      expect(await service.acceptSeenIdentity(String(route?.id), "key-of-an-impostor", "user:1")).toBe(false);
      expect((await routeFor())?.hostKeyFingerprint).toBe("key-A");
    });

    it("can be forgotten by a person (a reinstalled host), after which the next contact records the new one", async () => {
      const route = await routeFor();
      await service.acceptSeenIdentity(String(route?.id), "key-A", "user:1");
      await service.forgetHostIdentity("env1", "d1", String(route?.id));
      expect(await service.acceptSeenIdentity(String(route?.id), "key-after-reinstall", "user:1")).toBe(true);
    });

    it("can be confirmed by a person only if what they checked is what TRACE recorded", async () => {
      const route = String((await routeFor())?.id);
      await expect(service.confirmHostIdentity("env1", "d1", route, "key-A", "user:u1")).rejects.toThrow(/has not connected/);
      await service.acceptSeenIdentity(route, "key-A", "user:1");
      await expect(service.confirmHostIdentity("env1", "d1", route, "key-something-else", "user:u1")).rejects.toThrow(/do not confirm it/);
      await service.confirmHostIdentity("env1", "d1", route, "key-A", "user:u1");
      expect(store.routes[0]).toMatchObject({ hostKeyVerifiedBy: "user:u1" });

      const listed = await service.listForDevice("env1", "d1");
      expect(listed[0]).toMatchObject({ hostIdentity: "verified", credential: { id: "shared", scope: "environment" } });
    });

    it("a person accepts what answers: once, never over an existing identity, and never something that is not a host key", async () => {
      store.device({ id: "d1", ipAddresses: ["10.0.0.5"] });
      store.credential({ id: "own", deviceId: "d1" });
      const id = String((await routeFor())?.id);
      const KEY = "AAAAC3NzaC1lZDI1NTE5AAAAIkeyOfTheHost";

      await expect(service.acceptHostIdentity("env1", "d1", id, "not a key!", "user:1")).rejects.toThrow(/not a host key/);
      await service.acceptHostIdentity("env1", "d1", id, KEY, "user:1");
      expect(store.routes[0]).toMatchObject({ hostKeyFingerprint: KEY, hostKeyAcceptedBy: "user:1", hostKeyVerifiedBy: null });
      await service.acceptHostIdentity("env1", "d1", id, KEY, "user:2"); // the same identity again changes nothing
      expect(store.routes[0]).toMatchObject({ hostKeyAcceptedBy: "user:1" });
      await expect(service.acceptHostIdentity("env1", "d1", id, "AAAAC3NzaC1lZDI1NTE5AAAAIaDifferentHost", "user:1")).rejects.toThrow(/already has an identity on record/);
      await expect(service.acceptHostIdentity("env1", "d1", "another-route", KEY, "user:1")).rejects.toThrow(NotFoundException);
    });

    it("resetting an identity trusts nothing new: the route waits for a person, and says so", async () => {
      store.device({ id: "d1", ipAddresses: ["10.0.0.5"] });
      store.credential({ id: "own", deviceId: "d1" });
      const id = String((await routeFor())?.id);
      await service.acceptHostIdentity("env1", "d1", id, "AAAAC3NzaC1lZDI1NTE5AAAAIkeyOfTheHost", "user:1");
      await service.recordContact(id, { ok: true });
      expect((await service.listForDevice("env1", "d1"))[0].state).toBe("ready");

      await service.forgetHostIdentity("env1", "d1", id);

      expect(store.routes[0]).toMatchObject({ hostKeyFingerprint: null, hostKeyAcceptedBy: null });
      expect((await service.listForDevice("env1", "d1"))[0]).toMatchObject({ state: "needs-identity", hostIdentity: "unknown" });
      expect(await service.explainWithheld("env1", "d1", "SSH" as never)).toMatch(/Nobody has accepted the identity/);
    });

    it("lists a device's routes with how far each host's identity is established — and no secret", async () => {
      await routeFor("d1");
      expect((await service.listForDevice("env1", "d1"))[0]).toMatchObject({ endpoint: "10.0.0.5", hostIdentity: "unknown" });
      await service.acceptSeenIdentity(String(store.routes[0].id), "key-A", "user:1");
      expect((await service.listForDevice("env1", "d1"))[0]).toMatchObject({ hostIdentity: "accepted", hostKeyAcceptedBy: "user:1" });
      await expect(service.listForDevice("env1", "nope")).rejects.toThrow(NotFoundException);
    });
  });

  describe("what a person sees: how the route is doing", () => {
    let routeId: string;
    const state = async () => (await service.listForDevice("env1", "d1"))[0].state;
    beforeEach(async () => {
      store.device({ id: "d1", ipAddresses: ["10.0.0.5"] });
      store.credential({ id: "own", deviceId: "d1" });
      routeId = String((await routeFor())?.id);
    });

    it("needs an accepted identity → untested → ready → failing, with the reason TRACE gave", async () => {
      // A credential is on the route, but nobody has accepted who would receive it.
      expect(await state()).toBe("needs-identity");
      await service.acceptHostIdentity("env1", "d1", routeId, "AAAAC3NzaC1lZDI1NTE5AAAAIkeyOfTheHost", "user:1");
      expect(await state()).toBe("untested");
      await service.recordContact(routeId, { ok: true });
      expect(await state()).toBe("ready");
      await service.recordContact(routeId, { ok: false, reason: "SSH connection failed: connect ECONNREFUSED" });
      expect(await state()).toBe("failing");
      expect(store.routes[0]).toMatchObject({ lastContactOk: false, lastFailureReason: "SSH connection failed: connect ECONNREFUSED" });
      await service.recordContact(routeId, { ok: true });
      expect(store.routes[0]).toMatchObject({ lastContactOk: true, lastFailureReason: null });
    });

    it("a host answering with a different identity is flagged, the evidence kept, and the recorded identity NOT replaced", async () => {
      await service.acceptSeenIdentity(routeId, "key-A", "user:1");
      await service.recordContact(routeId, { ok: true });

      await service.recordContact(routeId, { ok: false, reason: "host key does not match", mismatchFingerprint: "key-of-something-else" });

      expect(await state()).toBe("identity-changed");
      expect(store.routes[0]).toMatchObject({ hostKeyFingerprint: "key-A", lastIdentityMismatchFingerprint: "key-of-something-else" });
      // It clears only when the original host answers again, or a person resets the trust.
      await service.recordContact(routeId, { ok: false, reason: "timeout" });
      expect(await state()).toBe("identity-changed");
      await service.forgetHostIdentity("env1", "d1", routeId);
      expect(store.routes[0]).toMatchObject({ hostKeyFingerprint: null, lastIdentityMismatchFingerprint: null });
      expect(await state()).not.toBe("identity-changed");
    });

    it("clears the flag when the recorded host answers again", async () => {
      await service.acceptSeenIdentity(routeId, "key-A", "user:1");
      await service.recordContact(routeId, { ok: false, mismatchFingerprint: "key-of-something-else" });
      await new Promise((resolve) => setTimeout(resolve, 5));
      await service.recordContact(routeId, { ok: true });
      expect(await state()).toBe("ready");
    });

    it("bounds what it keeps of a failure reason", async () => {
      await service.recordContact(routeId, { ok: false, reason: "x".repeat(10_000) });
      expect(String(store.routes[0].lastFailureReason)).toHaveLength(500);
    });
  });

  describe("trust that runs out, and trust taken away", () => {
    let routeId: string;
    beforeEach(async () => {
      store.device({ id: "d1", ipAddresses: ["10.0.0.5"] });
      store.credential({ id: "own", deviceId: "d1" });
      routeId = String((await routeFor())?.id);
    });

    it("sets an expiry in days, renews it by setting it again, and removes it with null", async () => {
      const before = Date.now();
      await service.setTrustExpiry("env1", "d1", routeId, 30);
      const expires = (store.routes[0].trustExpiresAt as Date).getTime();
      expect(expires).toBeGreaterThanOrEqual(before + 30 * 86_400_000);
      expect(expires).toBeLessThanOrEqual(Date.now() + 30 * 86_400_000);

      await service.setTrustExpiry("env1", "d1", routeId, null);
      expect(store.routes[0].trustExpiresAt).toBeNull();
    });

    it("reports an expired route as such, and says what a person has to do", async () => {
      store.routes[0].trustExpiresAt = new Date(Date.now() - 1000);
      expect((await service.listForDevice("env1", "d1"))[0].state).toBe("trust-expired");
      expect(await service.explainWithheld("env1", "d1", "SSH" as never)).toMatch(/Trust in this device's SSH route expired on \d{4}-\d{2}-\d{2}.*renews the trust/);
    });

    it("revoking takes the credential off and does NOT derive it again, but keeps the host's identity", async () => {
      await service.acceptSeenIdentity(routeId, "key-A", "user:1");

      await service.revoke("env1", "d1", routeId, "user:u1");

      expect(await routeFor()).toMatchObject({ credentialId: null, hostKeyFingerprint: "key-A" });
      expect((await service.listForDevice("env1", "d1"))[0].state).toBe("credential-withheld");
      await service.assignCredential("env1", "d1", routeId, "own", "user:u1");
      expect((await routeFor())?.credentialId).toBe("own");
    });

    it("refuses to change a route through the wrong device or environment", async () => {
      await expect(service.setTrustExpiry("env2", "d1", routeId, 30)).rejects.toThrow(NotFoundException);
      await expect(service.revoke("env1", "other-device", routeId, "user:u1")).rejects.toThrow(NotFoundException);
    });
  });
});
