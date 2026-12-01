import { AiActionClassification, AiMessageRole } from "@prisma/client";
import { AiChatService } from "./ai-chat.service";
import type { AiStreamEvent } from "./providers/ai-provider.interface";

async function* streamOf(events: AiStreamEvent[]): AsyncIterable<AiStreamEvent> {
  for (const event of events) yield event;
}

async function collect<T>(iterable: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const item of iterable) out.push(item);
  return out;
}

describe("AiChatService", () => {
  const settings = { getApiKey: jest.fn(), getSelectedModelOrDefault: jest.fn().mockResolvedValue("claude-sonnet-5") };
  const provider = { streamMessage: jest.fn() };
  const conversations = {
    appendMessage: jest.fn().mockResolvedValue({ id: "m1" }),
    setTitleIfUnset: jest.fn(),
    getWithMessages: jest.fn().mockResolvedValue({ messages: [], deviceContextId: null, deviceContextName: null }),
  };
  const tools = { run: jest.fn() };
  const approvals = { decide: jest.fn(), recordResult: jest.fn() };
  const proposals = { propose: jest.fn() };

  const service = new AiChatService(settings as never, provider as never, conversations as never, tools as never, approvals as never, proposals as never);

  beforeEach(() => jest.clearAllMocks());

  const baseParams = { environmentId: "env1", actor: "user:u1", conversationId: "c1", userMessage: "hi" };

  it("explains the missing-API-key limitation instead of attempting a provider call", async () => {
    settings.getApiKey.mockResolvedValue(undefined);

    const events = await collect(service.sendMessage(baseParams));

    expect(provider.streamMessage).not.toHaveBeenCalled();
    expect(events[0]).toMatchObject({ type: "error", retryable: false });
    expect((events[0] as { message: string }).message).toContain("Settings");
    expect(events.at(-1)).toMatchObject({ type: "done", messageId: null });
  });

  it("streams text deltas and persists the final assistant message with usage/cost", async () => {
    settings.getApiKey.mockResolvedValue("sk-ant-real-key");
    provider.streamMessage.mockReturnValue(
      streamOf([
        { type: "text_delta", text: "The " },
        { type: "text_delta", text: "Beelink is online." },
        { type: "usage", inputTokens: 100, outputTokens: 20 },
        { type: "message_stop", stopReason: "end_turn" },
      ]),
    );

    const events = await collect(service.sendMessage(baseParams));

    const text = events.filter((e) => e.type === "text").map((e) => (e as { text: string }).text).join("");
    expect(text).toBe("The Beelink is online.");
    const usage = events.find((e) => e.type === "usage") as { inputTokens: number; outputTokens: number; estimatedCostUsd: number | null };
    expect(usage.inputTokens).toBe(100);
    expect(usage.outputTokens).toBe(20);
    expect(usage.estimatedCostUsd).toBeGreaterThan(0); // claude-sonnet-5 has a known fallback price
    expect(conversations.appendMessage).toHaveBeenCalledWith(
      "c1",
      expect.objectContaining({ role: AiMessageRole.ASSISTANT, content: "The Beelink is online." }),
    );
  });

  it("auto-executes a READ_ONLY tool call and feeds the result back for a second provider turn", async () => {
    settings.getApiKey.mockResolvedValue("sk-ant-real-key");
    tools.run.mockResolvedValue([{ id: "d1", name: "beelink", onlineState: "ONLINE" }]);
    provider.streamMessage
      .mockReturnValueOnce(
        streamOf([
          { type: "tool_use", id: "tu1", name: "list_devices", input: {} },
          { type: "message_stop", stopReason: "tool_use" },
        ]),
      )
      .mockReturnValueOnce(
        streamOf([
          { type: "text_delta", text: "You have one device: beelink, online." },
          { type: "message_stop", stopReason: "end_turn" },
        ]),
      );

    const events = await collect(service.sendMessage(baseParams));

    expect(tools.run).toHaveBeenCalledWith("list_devices", {}, { environmentId: "env1", actor: "user:u1" });
    expect(proposals.propose).not.toHaveBeenCalled();
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: "tool_call", name: "list_devices" }),
        expect.objectContaining({ type: "tool_result", name: "list_devices", isError: false }),
      ]),
    );
    expect(provider.streamMessage).toHaveBeenCalledTimes(2);
    const finalText = events.filter((e) => e.type === "text").map((e) => (e as { text: string }).text).join("");
    expect(finalText).toBe("You have one device: beelink, online.");
  });

  it("does NOT execute an ADMINISTRATIVE tool call — it creates a pending approval instead", async () => {
    settings.getApiKey.mockResolvedValue("sk-ant-real-key");
    proposals.propose.mockResolvedValue({ id: "pa1" });
    provider.streamMessage.mockReturnValueOnce(
      streamOf([
        { type: "tool_use", id: "tu1", name: "execute_command", input: { deviceName: "beelink", command: "reboot" } },
        { type: "message_stop", stopReason: "tool_use" },
      ]),
    );
    // No second queued stream — if the service wrongly called the
    // provider a second time before approval, this would throw.
    provider.streamMessage.mockReturnValueOnce(streamOf([{ type: "message_stop", stopReason: "end_turn" }]));

    const events = await collect(service.sendMessage(baseParams));

    expect(tools.run).not.toHaveBeenCalled();
    expect(proposals.propose).toHaveBeenCalledWith(
      expect.objectContaining({ toolName: "execute_command", classification: AiActionClassification.ADMINISTRATIVE }),
    );
    expect(events).toEqual(expect.arrayContaining([expect.objectContaining({ type: "pending_approval", pendingActionId: "pa1" })]));
  });

  it("classifies a destructive perform_action(stop) as DESTRUCTIVE when gating for approval", async () => {
    settings.getApiKey.mockResolvedValue("sk-ant-real-key");
    proposals.propose.mockResolvedValue({ id: "pa2" });
    provider.streamMessage.mockReturnValueOnce(
      streamOf([
        { type: "tool_use", id: "tu1", name: "perform_action", input: { deviceId: "d1", action: "stop" } },
        { type: "message_stop", stopReason: "tool_use" },
      ]),
    );
    provider.streamMessage.mockReturnValueOnce(streamOf([{ type: "message_stop", stopReason: "end_turn" }]));

    await collect(service.sendMessage(baseParams));

    expect(proposals.propose).toHaveBeenCalledWith(expect.objectContaining({ classification: AiActionClassification.DESTRUCTIVE }));
  });

  it("shows the approver what the action is bound to and when the approval lapses", async () => {
    settings.getApiKey.mockResolvedValue("sk-ant-real-key");
    const binding = { version: 1, kind: "command", digest: "abc", targets: [{ deviceName: "beelink", destination: "10.0.0.5" }] };
    proposals.propose.mockResolvedValue({ id: "pa1", binding, expiresAt: new Date("2026-11-29T03:15:00.000Z") });
    provider.streamMessage.mockReturnValueOnce(
      streamOf([
        { type: "tool_use", id: "tu1", name: "execute_command", input: { deviceName: "beelink", command: "uptime" } },
        { type: "message_stop", stopReason: "tool_use" },
      ]),
    );
    provider.streamMessage.mockReturnValueOnce(streamOf([{ type: "message_stop", stopReason: "end_turn" }]));

    const events = await collect(service.sendMessage(baseParams));

    expect(events).toEqual(
      expect.arrayContaining([expect.objectContaining({ type: "pending_approval", pendingActionId: "pa1", binding, expiresAt: "2026-11-29T03:15:00.000Z" })]),
    );
  });

  it("tells the model why a proposal was refused instead of crashing the stream — nothing is queued, nothing runs", async () => {
    settings.getApiKey.mockResolvedValue("sk-ant-real-key");
    proposals.propose.mockRejectedValue(new Error('A command that uses stored secrets directly (--secret) can only be written and run by a person'));
    provider.streamMessage.mockReturnValueOnce(
      streamOf([
        { type: "tool_use", id: "tu1", name: "execute_command", input: { deviceName: "exec-1", command: "--secret db -- /usr/bin/psql" } },
        { type: "message_stop", stopReason: "tool_use" },
      ]),
    );
    provider.streamMessage.mockReturnValueOnce(streamOf([{ type: "message_stop", stopReason: "end_turn" }]));

    const events = await collect(service.sendMessage(baseParams));

    expect(tools.run).not.toHaveBeenCalled();
    expect(events.some((event) => event.type === "pending_approval")).toBe(false);
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: "tool_result", name: "execute_command", isError: true, output: expect.objectContaining({ proposed: false, error: expect.stringContaining("only be written and run by a person") }) }),
      ]),
    );
    expect(events.at(-1)).toMatchObject({ type: "done" });
    // The refusal went back to the model as the tool's result.
    const secondCall = provider.streamMessage.mock.calls[1][0];
    expect(JSON.stringify(secondCall.messages)).toContain("Not proposed, and not run");
  });

  it("surfaces a provider error event without crashing the stream", async () => {
    settings.getApiKey.mockResolvedValue("sk-ant-real-key");
    provider.streamMessage.mockReturnValue(streamOf([{ type: "error", message: "rate limited", retryable: true }]));

    const events = await collect(service.sendMessage(baseParams));

    expect(events).toEqual(expect.arrayContaining([{ type: "error", message: "rate limited", retryable: true }]));
    expect(events.at(-1)).toMatchObject({ type: "done" });
  });

  describe("resolveApproval", () => {
    it("executes the approved tool via the shared registry and records the result", async () => {
      const binding = { version: 1, kind: "action", digest: "abc", targets: [{ deviceId: "d1" }] };
      approvals.decide.mockResolvedValue({ toolName: "perform_action", toolInput: { deviceId: "d1", action: "stop" }, conversationId: "c1", binding });
      tools.run.mockResolvedValue({ success: true });

      const result = await service.resolveApproval("env1", "pa1", "user:u1", true);

      expect(approvals.decide).toHaveBeenCalledWith("env1", "pa1", "user:u1", true);
      // The tool runs under the approval it was given — the registry
      // uses the binding to refuse anything else.
      expect(tools.run).toHaveBeenCalledWith(
        "perform_action",
        { deviceId: "d1", action: "stop" },
        { environmentId: "env1", actor: "user:u1", approval: { pendingActionId: "pa1", binding } },
      );
      expect(approvals.recordResult).toHaveBeenCalledWith("pa1", { output: { success: true }, isError: false });
      expect(result).toEqual({ status: "executed", output: { success: true }, isError: false });
    });

    it("does not execute anything on rejection", async () => {
      approvals.decide.mockResolvedValue({ toolName: "execute_command", toolInput: {}, conversationId: "c1" });

      const result = await service.resolveApproval("env1", "pa1", "user:u1", false);

      expect(tools.run).not.toHaveBeenCalled();
      expect(result).toEqual({ status: "rejected" });
    });

    it("works for an MCP-originated pending action with no conversation to append a message to", async () => {
      approvals.decide.mockResolvedValue({ toolName: "perform_action", toolInput: { deviceId: "d1", action: "start" }, conversationId: null });
      tools.run.mockResolvedValue({ success: true });

      const result = await service.resolveApproval("env1", "pa1", "user:u1", true);

      expect(result).toEqual({ status: "executed", output: { success: true }, isError: false });
      expect(conversations.appendMessage).not.toHaveBeenCalled();
    });
  });
});
