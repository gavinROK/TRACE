import { BadRequestException, ForbiddenException, GoneException, NotFoundException } from "@nestjs/common";
import { AiActionClassification, AiPendingActionStatus } from "@prisma/client";
import { ApprovalsService } from "./approvals.service";

describe("ApprovalsService", () => {
  const prisma = {
    aiPendingAction: {
      create: jest.fn(),
      findFirst: jest.fn(),
      findMany: jest.fn(),
      updateMany: jest.fn(),
    },
  };
  const auditLog = { record: jest.fn() };
  /** Says yes unless a test says otherwise: these tests are about the approval itself, not about who may give one. */
  const authz = { assertEnvironment: jest.fn(async (_who: string, _environmentId: string, _permission: string): Promise<unknown> => ({})) };
  const service = new ApprovalsService(prisma as never, auditLog as never, authz as never);

  const binding = {
    version: 1 as const,
    kind: "command" as const,
    digest: "abc",
    targets: [
      { deviceId: "d1", deviceName: "beelink", protocol: "SSH" as const, provider: "DIRECT" as const, destination: "10.0.0.5", port: null, credentialId: "cred-1", credentialScope: "device" as const, routeId: "r1", hostIdentity: "h1", context: null },
    ],
  };

  beforeEach(() => {
    jest.clearAllMocks();
    prisma.aiPendingAction.create.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({ id: "pa1", ...data }));
    prisma.aiPendingAction.updateMany.mockResolvedValue({ count: 0 });
  });

  describe("create", () => {
    it("persists a PENDING row with what it is bound to and when it lapses, and audits it as 'proposed'", async () => {
      const before = Date.now();
      const pending = await service.create({
        conversationId: "c1",
        environmentId: "env1",
        toolName: "execute_command",
        toolInput: { deviceName: "beelink", command: "rm -rf /" },
        classification: AiActionClassification.ADMINISTRATIVE,
        requestedBy: "user:u1",
        binding,
      });

      const written = prisma.aiPendingAction.create.mock.calls[0][0].data;
      expect(written.binding).toEqual(binding);
      expect(written.toolInput).toEqual({ deviceName: "beelink", command: "rm -rf /" });
      expect(written.expiresAt.getTime()).toBeGreaterThanOrEqual(before + 15 * 60_000);
      expect(written.expiresAt.getTime()).toBeLessThanOrEqual(Date.now() + 15 * 60_000);
      expect(pending.id).toBe("pa1");
      expect(auditLog.record).toHaveBeenCalledWith(
        expect.objectContaining({
          action: "ai.tool.execute_command.proposed",
          outcome: "success",
          detail: expect.objectContaining({ targets: [{ device: "beelink", via: "DIRECT", destination: "10.0.0.5", credentialScope: "device" }] }),
        }),
      );
    });

    it("works with no conversationId at all — an MCP-originated pending action", async () => {
      await service.create({
        environmentId: "env1",
        toolName: "perform_action",
        toolInput: { deviceId: "d1", action: "stop" },
        classification: AiActionClassification.DESTRUCTIVE,
        requestedBy: "claude-mcp",
        binding: { ...binding, kind: "action" },
      });

      expect(prisma.aiPendingAction.create).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ conversationId: undefined, requestedBy: "claude-mcp" }) }),
      );
      expect(auditLog.record).toHaveBeenCalledWith(expect.objectContaining({ detail: expect.objectContaining({ source: "mcp" }) }));
    });

    it("cannot hold an approval for a device-affecting action that is not bound to a target — an error, never an unbound approval", async () => {
      for (const toolName of ["execute_command", "execute_group_command", "perform_action"]) {
        for (const missing of [undefined, null, { ...binding, targets: [] }]) {
          await expect(
            service.create({ environmentId: "env1", toolName, toolInput: { deviceName: "beelink", command: "uptime" }, classification: AiActionClassification.ADMINISTRATIVE, requestedBy: "claude-mcp", binding: missing as never }),
          ).rejects.toThrow(/must be proposed through ProposalsService/);
        }
      }
      expect(prisma.aiPendingAction.create).not.toHaveBeenCalled();
    });

    it("gives every proposal an expiry, bound or not", async () => {
      await service.create({
        environmentId: "env1",
        toolName: "update_device",
        toolInput: { deviceId: "d1", tags: ["rack-2"] },
        classification: AiActionClassification.ADMINISTRATIVE,
        requestedBy: "claude-mcp",
      });
      expect(prisma.aiPendingAction.create.mock.calls[0][0].data.expiresAt).toBeInstanceOf(Date);
    });

    it("refuses a proposal the secret scrubber would alter — the queue never stores a secret, and never stores something other than what would run", async () => {
      for (const toolInput of [
        { deviceId: "d1", notes: "password: hunter2secretvalue" },
        { deviceName: "beelink", command: "curl -H 'x: y' https://example.test -d api_key=abcdefgh12345678" },
        { deviceId: "d1", action: "start", params: { token: "abcdefgh12345678" } },
      ]) {
        await expect(
          service.create({ conversationId: "c1", environmentId: "env1", toolName: "update_device", toolInput, classification: AiActionClassification.ADMINISTRATIVE, requestedBy: "user:u1" }),
        ).rejects.toThrow(BadRequestException);
      }
      expect(prisma.aiPendingAction.create).not.toHaveBeenCalled();
      expect(auditLog.record).toHaveBeenCalledWith(expect.objectContaining({ outcome: "denied", detail: expect.objectContaining({ reason: "input contains secret-shaped text" }) }));
      // The refusal's own audit entry does not carry the secret either.
      expect(JSON.stringify(auditLog.record.mock.calls)).not.toContain("hunter2secretvalue");
    });
  });

  describe("lists", () => {
    it("listPendingForEnvironment returns every pending, unexpired action regardless of source — and marks the overdue ones EXPIRED", async () => {
      prisma.aiPendingAction.findMany.mockResolvedValue([]);

      await service.listPendingForEnvironment("env1");

      const sweep = prisma.aiPendingAction.updateMany.mock.calls[0][0];
      expect(sweep.where).toMatchObject({ environmentId: "env1", status: AiPendingActionStatus.PENDING, OR: [{ expiresAt: null }, { expiresAt: { lte: expect.any(Date) } }] });
      expect(sweep.data).toMatchObject({ status: AiPendingActionStatus.EXPIRED });
      expect(prisma.aiPendingAction.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { environmentId: "env1", status: AiPendingActionStatus.PENDING, expiresAt: { gt: expect.any(Date) } } }),
      );
    });

    it("listPendingForConversation leaves out what can no longer be approved", async () => {
      prisma.aiPendingAction.findMany.mockResolvedValue([]);
      await service.listPendingForConversation("c1");
      expect(prisma.aiPendingAction.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { conversationId: "c1", status: AiPendingActionStatus.PENDING, expiresAt: { gt: expect.any(Date) } } }),
      );
    });
  });

  describe("decide", () => {
    const pendingRow = (overrides: Record<string, unknown> = {}) => ({
      id: "pa1",
      status: AiPendingActionStatus.PENDING,
      toolName: "perform_action",
      toolInput: { deviceId: "d1", action: "stop" },
      classification: AiActionClassification.DESTRUCTIVE,
      conversationId: null,
      binding,
      expiresAt: new Date(Date.now() + 60_000),
      ...overrides,
    });

    it("the AI/MCP service-token identity can never decide its own pending action", async () => {
      prisma.aiPendingAction.findFirst.mockResolvedValue(pendingRow());

      await expect(service.decide("env1", "pa1", "claude-mcp", true)).rejects.toThrow(ForbiddenException);
      expect(prisma.aiPendingAction.updateMany).not.toHaveBeenCalled();
    });

    it("a real user decision marks the action APPROVED, audits who decided, and returns the binding it must run under", async () => {
      prisma.aiPendingAction.findFirst.mockResolvedValue(pendingRow());
      prisma.aiPendingAction.updateMany.mockResolvedValue({ count: 1 });

      const result = await service.decide("env1", "pa1", "user:u1", true);

      expect(result).toMatchObject({ toolName: "perform_action", conversationId: null, binding });
      // The write itself is conditional on the action still being PENDING
      // AND still inside its window — expiry is part of the claim, not a
      // check made before it.
      expect(prisma.aiPendingAction.updateMany.mock.calls[0][0].where).toEqual({
        id: "pa1",
        environmentId: "env1",
        status: AiPendingActionStatus.PENDING,
        expiresAt: { gt: expect.any(Date) },
      });
      expect(prisma.aiPendingAction.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ status: AiPendingActionStatus.APPROVED, decidedBy: "user:u1" }) }),
      );
      expect(auditLog.record).toHaveBeenCalledWith(expect.objectContaining({ action: "ai.tool.perform_action.approved" }));
    });

    it("refuses to approve an expired action, marks it EXPIRED and says nothing was run", async () => {
      prisma.aiPendingAction.findFirst.mockResolvedValue(pendingRow({ expiresAt: new Date(Date.now() - 1_000) }));
      prisma.aiPendingAction.updateMany
        .mockResolvedValueOnce({ count: 0 }) // the approval claim finds no row inside its window
        .mockResolvedValueOnce({ count: 1 }); // the expiry sweep takes it

      await expect(service.decide("env1", "pa1", "user:u1", true)).rejects.toThrow(GoneException);

      expect(prisma.aiPendingAction.updateMany.mock.calls[1][0]).toMatchObject({
        where: { id: "pa1", environmentId: "env1", status: AiPendingActionStatus.PENDING },
        data: { status: AiPendingActionStatus.EXPIRED },
      });
      expect(auditLog.record).toHaveBeenCalledWith(expect.objectContaining({ action: "ai.tool.perform_action.expired", outcome: "denied" }));
      expect(auditLog.record).not.toHaveBeenCalledWith(expect.objectContaining({ action: "ai.tool.perform_action.approved" }));
    });

    it("treats a row with no expiry (proposed before expiry existed) as expired — nothing is approvable forever", async () => {
      prisma.aiPendingAction.findFirst.mockResolvedValue(pendingRow({ expiresAt: null, binding: null }));
      prisma.aiPendingAction.updateMany.mockResolvedValueOnce({ count: 0 }).mockResolvedValueOnce({ count: 1 });

      await expect(service.decide("env1", "pa1", "user:u1", true)).rejects.toThrow(/expired before it was approved/);
    });

    it("gives the same answer for a row that was already swept to EXPIRED", async () => {
      prisma.aiPendingAction.findFirst.mockResolvedValue(pendingRow({ status: AiPendingActionStatus.EXPIRED }));

      await expect(service.decide("env1", "pa1", "user:u1", true)).rejects.toThrow(GoneException);
      await expect(service.decide("env1", "pa1", "user:u1", false)).rejects.toThrow(/expired before it was approved/);
      expect(prisma.aiPendingAction.updateMany).not.toHaveBeenCalled();
    });

    it("still lets a person reject something stale — saying no needs no window", async () => {
      prisma.aiPendingAction.findFirst.mockResolvedValue(pendingRow({ expiresAt: new Date(Date.now() - 86_400_000) }));
      prisma.aiPendingAction.updateMany.mockResolvedValue({ count: 1 });

      await service.decide("env1", "pa1", "user:u1", false);

      expect(prisma.aiPendingAction.updateMany.mock.calls[0][0].where).toEqual({ id: "pa1", environmentId: "env1", status: AiPendingActionStatus.PENDING });
      expect(prisma.aiPendingAction.updateMany.mock.calls[0][0].data).toMatchObject({ status: AiPendingActionStatus.REJECTED });
    });

    it("lets exactly one of two simultaneous approvals through — the loser must not go on to execute the action", async () => {
      prisma.aiPendingAction.findFirst.mockResolvedValue(pendingRow({ toolName: "execute_command", toolInput: { deviceName: "web-1", command: "/usr/bin/id" } }));
      prisma.aiPendingAction.updateMany
        .mockResolvedValueOnce({ count: 1 }) // first approval claims it
        .mockResolvedValueOnce({ count: 0 }) // second finds nothing to claim
        .mockResolvedValueOnce({ count: 0 }); // ...and it had not expired either: it was simply taken

      const outcomes = await Promise.allSettled([service.decide("env1", "pa1", "user:u1", true), service.decide("env1", "pa1", "user:u1", true)]);

      expect(outcomes.map((outcome) => outcome.status).sort()).toEqual(["fulfilled", "rejected"]);
      const reason = (outcomes.find((outcome) => outcome.status === "rejected") as PromiseRejectedResult).reason;
      expect(reason).toBeInstanceOf(BadRequestException);
      expect(reason.message).toBe("This action was already decided");
    });

    it("rejects deciding an already-decided action a second time", async () => {
      prisma.aiPendingAction.findFirst.mockResolvedValue(pendingRow({ status: AiPendingActionStatus.APPROVED }));
      await expect(service.decide("env1", "pa1", "user:u1", true)).rejects.toThrow(BadRequestException);
    });
  });

  it("throws NotFoundException for a pending action outside the environment", async () => {
    prisma.aiPendingAction.findFirst.mockResolvedValue(null);
    await expect(service.get("env1", "missing")).rejects.toThrow(NotFoundException);
  });
});
