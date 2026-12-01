import { BadRequestException } from "@nestjs/common";
import { AiActionClassification } from "@prisma/client";
import { ProposalsService } from "./proposals.service";

describe("ProposalsService", () => {
  const binder = { bind: jest.fn() };
  const approvals = { create: jest.fn() };
  const auditLog = { record: jest.fn() };
  const service = new ProposalsService(binder as never, approvals as never, auditLog as never);

  const params = {
    environmentId: "env1",
    toolName: "execute_command",
    toolInput: { deviceName: "web-1", command: "uptime" },
    classification: AiActionClassification.ADMINISTRATIVE,
    requestedBy: "claude-mcp",
  };

  beforeEach(() => jest.clearAllMocks());

  it("resolves what the action would do and stores that with the proposal", async () => {
    const binding = { version: 1, kind: "command", digest: "abc", targets: [{ deviceId: "d1" }] };
    binder.bind.mockResolvedValue(binding);
    approvals.create.mockResolvedValue({ id: "pa1" });

    const pending = await service.propose(params);

    expect(binder.bind).toHaveBeenCalledWith("env1", "execute_command", { deviceName: "web-1", command: "uptime" });
    expect(approvals.create).toHaveBeenCalledWith({ ...params, binding });
    expect(pending).toEqual({ id: "pa1" });
  });

  it("queues nothing when the action cannot be bound, and records the refusal with its reason", async () => {
    binder.bind.mockRejectedValue(new BadRequestException("A command that uses stored secrets directly (--secret) can only be written and run by a person"));

    await expect(service.propose(params)).rejects.toThrow(BadRequestException);

    expect(approvals.create).not.toHaveBeenCalled();
    expect(auditLog.record).toHaveBeenCalledWith(
      expect.objectContaining({
        actor: "claude-mcp",
        action: "ai.tool.execute_command.proposed",
        outcome: "denied",
        detail: expect.objectContaining({ source: "mcp", reason: expect.stringContaining("only be written and run by a person") }),
      }),
    );
  });

  it("passes tools that do not act on a device through unbound", async () => {
    binder.bind.mockResolvedValue(null);
    approvals.create.mockResolvedValue({ id: "pa2" });

    await service.propose({ ...params, conversationId: "c1", toolName: "update_device", toolInput: { deviceId: "d1", tags: ["x"] } });

    expect(approvals.create).toHaveBeenCalledWith(expect.objectContaining({ toolName: "update_device", binding: null, conversationId: "c1" }));
  });
});
