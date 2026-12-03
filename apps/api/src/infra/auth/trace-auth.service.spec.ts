import { ConflictException, HttpException, UnauthorizedException } from "@nestjs/common";
import * as bcrypt from "bcryptjs";
import { TraceAuthService } from "./trace-auth.service";

describe("TraceAuthService", () => {
  const prisma = {
    traceUser: { count: jest.fn(), create: jest.fn(), findUnique: jest.fn() },
    traceSession: { create: jest.fn(), findUnique: jest.fn(), deleteMany: jest.fn() },
    organization: { findMany: jest.fn(), findUnique: jest.fn(), create: jest.fn() },
    organizationMember: { create: jest.fn() },
    $transaction: jest.fn(),
  };
  let service: TraceAuthService;

  beforeEach(() => {
    jest.clearAllMocks();
    service = new TraceAuthService(prisma as never); // a fresh sign-in limiter for every test
    prisma.$transaction.mockImplementation(async (work: (tx: typeof prisma) => Promise<unknown>) => work(prisma));
    prisma.organization.findMany.mockResolvedValue([]);
    prisma.organization.findUnique.mockResolvedValue(null);
    prisma.organization.create.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({ id: "org1", ...data }));
    prisma.traceUser.create.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({ id: "u1", ...data }));
  });

  describe("bootstrap (first-run setup)", () => {
    it("works only while there is no account: it is not how a second person is added", async () => {
      prisma.traceUser.count.mockResolvedValue(1);

      await expect(service.bootstrap("a@b.com", "password123")).rejects.toThrow(ConflictException);
      expect(prisma.traceUser.create).not.toHaveBeenCalled();
    });

    it("hashes the password before storing it, and stores the address in one spelling", async () => {
      prisma.traceUser.count.mockResolvedValue(0);

      await service.bootstrap("  Owner@Example.COM ", "password123");

      const stored = prisma.traceUser.create.mock.calls[0][0].data;
      expect(stored.email).toBe("owner@example.com");
      expect(stored.passwordHash).not.toBe("password123");
      expect(await bcrypt.compare("password123", stored.passwordHash)).toBe(true);
    });

    it("creates the organization the first account owns", async () => {
      prisma.traceUser.count.mockResolvedValue(0);
      prisma.organization.findUnique.mockResolvedValueOnce({ id: "legacy" }).mockResolvedValue(null); // "home" is taken

      await service.bootstrap("a@b.com", "password123");

      expect(prisma.organization.create).toHaveBeenCalledWith({ data: { name: "Home", slug: "home-2" } });
      expect(prisma.organizationMember.create).toHaveBeenCalledWith({ data: { organizationId: "org1", userId: "u1", role: "OWNER" } });
    });

    it("an upgraded install whose environments already have an organization: the first account owns that one, not a new empty one", async () => {
      prisma.traceUser.count.mockResolvedValue(0);
      prisma.organization.findMany.mockResolvedValue([{ id: "existing" }]);

      await service.bootstrap("a@b.com", "password123");

      expect(prisma.organization.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { infraEnvironments: { some: {} }, members: { none: {} } } }));
      expect(prisma.organization.create).not.toHaveBeenCalled();
      expect(prisma.organizationMember.create).toHaveBeenCalledWith({ data: { organizationId: "existing", userId: "u1", role: "OWNER" } });
    });

    it("two first-run requests arriving together cannot both win", async () => {
      prisma.traceUser.count.mockResolvedValueOnce(0).mockResolvedValueOnce(1); // someone got there between the check and the write

      await expect(service.bootstrap("a@b.com", "password123")).rejects.toThrow(ConflictException);
      expect(prisma.traceUser.create).not.toHaveBeenCalled();
    });
  });

  describe("login", () => {
    it("rejects an unknown email", async () => {
      prisma.traceUser.findUnique.mockResolvedValue(null);

      await expect(service.login("nobody@example.com", "x")).rejects.toThrow(UnauthorizedException);
    });

    it("rejects a wrong password", async () => {
      prisma.traceUser.findUnique.mockResolvedValue({
        id: "u1",
        passwordHash: await bcrypt.hash("correct-password", 10),
      });

      await expect(service.login("a@b.com", "wrong-password")).rejects.toThrow(UnauthorizedException);
    });

    it("issues a session on a correct password", async () => {
      prisma.traceUser.findUnique.mockResolvedValue({
        id: "u1",
        passwordHash: await bcrypt.hash("correct-password", 10),
      });
      prisma.traceSession.create.mockResolvedValue({});

      const session = await service.login("a@b.com", "correct-password");

      expect(session.token).toHaveLength(43); // 32 random bytes, base64url
      expect(prisma.traceSession.create).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ userId: "u1" }) }),
      );
    });
  });

  describe("guessing at a password", () => {
    const refusal = (attempt: Promise<unknown>): Promise<HttpException> =>
      attempt.then(
        () => {
          throw new Error("expected the sign-in to be refused");
        },
        (error: unknown) => error as HttpException,
      );
    const wrong = () => refusal(service.login("Victim@Example.com", "wrong-password"));

    it("locks an address out after five wrong passwords — even with the right one — and says when to try again", async () => {
      prisma.traceUser.findUnique.mockResolvedValue({ id: "u1", passwordHash: await bcrypt.hash("correct-password", 4) });
      for (let attempt = 0; attempt < 5; attempt++) expect((await wrong()).getStatus()).toBe(401);

      const locked = await refusal(service.login("victim@example.com", "correct-password"));
      expect(locked.getStatus()).toBe(429);
      expect(locked.message).toMatch(/Try again in 1 minute.*security key/);
      expect(prisma.traceSession.create).not.toHaveBeenCalled();
    });

    // An address with no account is checked against a stand-in hash of the real, production cost — on purpose,
    // so that it takes as long as a real one. Five of those take seconds on a busy machine: the time allowed
    // here is for the machine, and says nothing about the lock.
    it("answers the same for an address with no account, so the lock does not reveal which addresses exist", async () => {
      prisma.traceUser.findUnique.mockResolvedValue(null);
      for (let attempt = 0; attempt < 5; attempt++) expect((await wrong()).getStatus()).toBe(401);
      expect((await wrong()).getStatus()).toBe(429);
    }, 60_000);

    it("a correct password before the lock clears the count; other addresses are unaffected", async () => {
      prisma.traceUser.findUnique.mockResolvedValue({ id: "u1", passwordHash: await bcrypt.hash("correct-password", 4) });
      prisma.traceSession.create.mockResolvedValue({});
      for (let attempt = 0; attempt < 4; attempt++) await wrong();
      await expect(service.login("victim@example.com", "correct-password")).resolves.toMatchObject({ token: expect.any(String) });
      for (let attempt = 0; attempt < 4; attempt++) expect((await wrong()).getStatus()).toBe(401); // counted from zero again
      await expect(service.login("someone-else@example.com", "correct-password")).resolves.toBeDefined();
    });

    it("finds the account whatever case the address is typed in", async () => {
      prisma.traceUser.findUnique.mockResolvedValue(null);
      await wrong();
      expect(prisma.traceUser.findUnique).toHaveBeenCalledWith({ where: { email: "victim@example.com" } });
    });
  });

  describe("changing a password", () => {
    const change = async (current: string, next: string) => {
      const updates = { traceUser: { update: jest.fn(async (_args: { data: { passwordHash: string } }) => ({})) } };
      Object.assign(prisma.traceUser, updates.traceUser);
      prisma.$transaction.mockImplementation(async (operations: unknown) => operations);
      prisma.traceUser.findUnique.mockResolvedValue({ id: "u1", email: "a@b.com", passwordHash: await bcrypt.hash("current-password", 4) });
      return { result: service.changePassword("u1", current, next, "this-session-token"), updates };
    };

    it("asks for the current password again, and refuses the wrong one", async () => {
      const { result, updates } = await change("not-the-password", "a-new-password");
      await expect(result).rejects.toThrow(/current password is not right/);
      expect(updates.traceUser.update).not.toHaveBeenCalled();
    });

    it("stores only a hash of the new one, and ends every other session of that person", async () => {
      const { result, updates } = await change("current-password", "a-new-password");
      await expect(result).resolves.toBeUndefined();
      const stored = updates.traceUser.update.mock.calls[0][0].data.passwordHash;
      expect(stored).not.toContain("a-new-password");
      expect(await bcrypt.compare("a-new-password", stored)).toBe(true);
      expect(prisma.traceSession.deleteMany).toHaveBeenCalledWith({ where: { userId: "u1", NOT: { tokenHash: expect.stringMatching(/^[0-9a-f]{64}$/) } } });
    });

    it("refuses a new password that is the same as the old one", async () => {
      const { result } = await change("current-password", "current-password");
      await expect(result).rejects.toThrow(ConflictException);
    });
  });

  describe("validateSessionToken", () => {
    it("returns undefined for an expired session", async () => {
      prisma.traceSession.findUnique.mockResolvedValue({
        expiresAt: new Date(Date.now() - 1000),
        user: { id: "u1" },
      });

      expect(await service.validateSessionToken("token")).toBeUndefined();
    });

    it("returns the user for a still-valid session", async () => {
      prisma.traceSession.findUnique.mockResolvedValue({
        expiresAt: new Date(Date.now() + 1000 * 60),
        user: { id: "u1" },
      });

      expect(await service.validateSessionToken("token")).toEqual({ id: "u1" });
    });

    it("never stores the raw token — only its hash is looked up", async () => {
      prisma.traceSession.findUnique.mockResolvedValue(null);

      await service.validateSessionToken("raw-token-value");

      const where = prisma.traceSession.findUnique.mock.calls[0][0].where;
      expect(where.tokenHash).not.toBe("raw-token-value");
      expect(where.tokenHash).toHaveLength(64); // sha256 hex
    });
  });
});
