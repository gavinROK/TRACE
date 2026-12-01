import { BadRequestException, ConflictException, NotFoundException } from "@nestjs/common";
import { digestOf } from "./digest";
import { ExecutionBinderService, approvalTtlMs } from "./execution-binder.service";
import { buildAccessFixture } from "./access.testing";

describe("ExecutionBinderService", () => {
  const fixture = buildAccessFixture();
  const binder = new ExecutionBinderService(fixture.resolver);
  const venyaInspect = jest.fn((command: string) => ({ secretKeys: command.startsWith("--secret") ? ["db_password"] : [] }));

  beforeEach(() => {
    fixture.reset();
    Object.assign(fixture.connectors, {
      SSH: { executeCommand: jest.fn() },
      VENYA_AGENT: { executeCommand: jest.fn(), inspectCommand: venyaInspect },
      PROXMOX_API: { performAction: jest.fn() },
    });
    fixture.addDevice({ id: "d1", name: "web-1", ipAddresses: ["10.0.0.5"], managementProtocols: ["SSH"] });
    fixture.addDevice({ id: "d2", name: "exec-1", ipAddresses: ["exec-1"], managementProtocols: ["VENYA_AGENT"] });
    fixture.addDevice({ id: "vm1", name: "vm-101", ipAddresses: ["10.0.0.2"], managementProtocols: ["PROXMOX_API"], providerRef: { node: "pve", vmid: 101 } });
    fixture.credentials.push({ id: "cred-ssh", protocol: "SSH", deviceId: "d1", payload: { username: "ops" } });
    fixture.credentials.push({ id: "cred-venya", protocol: "VENYA_AGENT", deviceId: null, payload: { serverUrl: "https://core", accessToken: "tok" } });
    fixture.credentials.push({ id: "cred-pve", protocol: "PROXMOX_API", deviceId: null, payload: {} });
  });

  describe("bind", () => {
    it("binds a command to the device, the route, the destination, the credential and the exact text", async () => {
      const binding = await binder.bind("env1", "execute_command", { deviceName: "web-1", command: "uptime", timeoutMs: 9_999_999 });

      expect(binding).toEqual({
        version: 1,
        kind: "command",
        digest: digestOf({ command: "uptime" }),
        timeoutMs: 300_000, // clamped when bound, so the approver sees the real limit
        targets: [
          { deviceId: "d1", deviceName: "web-1", protocol: "SSH", provider: "DIRECT", destination: "10.0.0.5", port: null, credentialId: "cred-ssh", credentialScope: "device", routeId: "route-d1-SSH", hostIdentity: expect.stringMatching(/^[0-9a-f]{64}$/), context: null },
        ],
      });
    });

    it("binds every device of a group command, in order", async () => {
      const binding = await binder.bind("env1", "execute_group_command", { deviceNames: ["exec-1", "web-1"], command: "/usr/bin/id" });
      expect(binding?.targets.map((target) => [target.deviceName, target.provider, target.destination])).toEqual([
        ["exec-1", "VENYA", "exec-1"],
        ["web-1", "DIRECT", "10.0.0.5"],
      ]);
    });

    it("binds an action to the guest it would land on", async () => {
      const binding = await binder.bind("env1", "perform_action", { deviceId: "vm1", action: "stop" });
      expect(binding).toMatchObject({ kind: "action", digest: digestOf({ action: "stop", params: null }) });
      expect(binding?.targets[0]).toMatchObject({ deviceId: "vm1", protocol: "PROXMOX_API", credentialScope: "environment" });
      expect(binding?.targets[0].context).toMatch(/^[0-9a-f]{64}$/);
    });

    it("leaves tools that do not act on a device unbound", async () => {
      expect(await binder.bind("env1", "update_device", { deviceId: "d1", tags: ["x"] })).toBeNull();
    });

    it("cannot bind — so cannot propose — an action whose target cannot be established", async () => {
      await expect(binder.bind("env1", "execute_command", { deviceName: "nobody", command: "uptime" })).rejects.toThrow(NotFoundException);
      fixture.credentials.length = 0;
      await expect(binder.bind("env1", "execute_command", { deviceName: "web-1", command: "uptime" })).rejects.toThrow("No SSH credential enrolled");
      await expect(binder.bind("env1", "execute_command", { deviceName: "web-1" })).rejects.toThrow(BadRequestException);
    });

    it("refuses a command that names provider-held secrets: an AI may not author one", async () => {
      await expect(binder.bind("env1", "execute_command", { deviceName: "exec-1", command: "--secret db_password -- /usr/bin/psql" })).rejects.toThrow(
        /can only be written and run by a person/,
      );
      await expect(
        binder.bind("env1", "execute_group_command", { deviceNames: ["web-1", "exec-1"], command: "--secret db_password -- /usr/bin/psql" }),
      ).rejects.toThrow(BadRequestException);
      // The same text on a device that does not interpret it is just a (failing) command.
      await expect(binder.bind("env1", "execute_command", { deviceName: "web-1", command: "--secret db_password -- /usr/bin/psql" })).resolves.toBeTruthy();
    });

    it("will not hold an approval to a host TRACE has never identified: a person makes first contact", async () => {
      fixture.unidentified.add("d1");
      await expect(binder.bind("env1", "execute_command", { deviceName: "web-1", command: "uptime" })).rejects.toThrow(/has not connected to "web-1" yet/);
      await expect(binder.bind("env1", "execute_group_command", { deviceNames: ["exec-1", "web-1"], command: "/usr/bin/id" })).rejects.toThrow(/no record of that host's identity/);
      // A provider-carried route has no host key of its own to pin; venya authenticates its executors.
      await expect(binder.bind("env1", "execute_command", { deviceName: "exec-1", command: "/usr/bin/id" })).resolves.toBeTruthy();
    });

    it("bounds a group proposal: at most 64 devices, none listed twice", async () => {
      await expect(binder.bind("env1", "execute_group_command", { deviceNames: Array.from({ length: 65 }, (_, i) => `h${i}`), command: "uptime" })).rejects.toThrow(/at most 64/);
      await expect(binder.bind("env1", "execute_group_command", { deviceNames: ["web-1", "web-1"], command: "uptime" })).rejects.toThrow(/more than once/);
      await expect(binder.bind("env1", "execute_group_command", { deviceNames: [], command: "uptime" })).rejects.toThrow(BadRequestException);
    });
  });

  describe("verify", () => {
    const approvalFor = async (tool: string, input: Record<string, unknown>) => ({ pendingActionId: "pa1", binding: await binder.bind("env1", tool, input) });

    it("returns the binding when what is about to run is what was bound", async () => {
      const input = { deviceName: "web-1", command: "uptime" };
      const bound = binder.verify("execute_command", input, await approvalFor("execute_command", input));
      expect(bound.targets[0].deviceId).toBe("d1");
    });

    it("refuses a device-affecting tool with no approval, or an approval with no usable binding — fail closed", () => {
      const input = { deviceName: "web-1", command: "uptime" };
      for (const approval of [undefined, { pendingActionId: "pa1", binding: null }, { pendingActionId: "pa1", binding: {} }, { pendingActionId: "pa1", binding: { version: 2 } }, { pendingActionId: "", binding: { version: 1, kind: "command", digest: "x", targets: [{}] } }]) {
        expect(() => binder.verify("execute_command", input, approval as never)).toThrow(ConflictException);
      }
    });

    it("refuses when the command, the device, the device list or the action differs from what was bound", async () => {
      const command = await approvalFor("execute_command", { deviceName: "web-1", command: "uptime" });
      expect(() => binder.verify("execute_command", { deviceName: "web-1", command: "uptime; rm -rf /" }, command)).toThrow(ConflictException);
      expect(() => binder.verify("execute_command", { deviceName: "exec-1", command: "uptime" }, command)).toThrow(ConflictException);
      expect(() => binder.verify("perform_action", { deviceId: "d1", action: "stop" }, command)).toThrow(ConflictException);

      const group = await approvalFor("execute_group_command", { deviceNames: ["web-1", "exec-1"], command: "/usr/bin/id" });
      expect(() => binder.verify("execute_group_command", { deviceNames: ["web-1"], command: "/usr/bin/id" }, group)).toThrow(ConflictException);
      expect(() => binder.verify("execute_group_command", { deviceNames: ["exec-1", "web-1"], command: "/usr/bin/id" }, group)).toThrow(ConflictException);
      expect(() => binder.verify("execute_group_command", { deviceNames: ["web-1", "exec-1"], command: "/usr/bin/id" }, group)).not.toThrow();

      const action = await approvalFor("perform_action", { deviceId: "vm1", action: "start" });
      expect(() => binder.verify("perform_action", { deviceId: "vm1", action: "stop" }, action)).toThrow(ConflictException);
      expect(() => binder.verify("perform_action", { deviceId: "vm1", action: "start", params: { force: true } }, action)).toThrow(ConflictException);
      expect(() => binder.verify("perform_action", { deviceId: "vm1", action: "start" }, action)).not.toThrow();
    });
  });
});

describe("approvalTtlMs", () => {
  const original = process.env.TRACE_APPROVAL_TTL_MS;
  afterEach(() => {
    if (original === undefined) delete process.env.TRACE_APPROVAL_TTL_MS;
    else process.env.TRACE_APPROVAL_TTL_MS = original;
  });

  it("defaults to fifteen minutes and cannot be configured to 'never' or to seconds", () => {
    delete process.env.TRACE_APPROVAL_TTL_MS;
    expect(approvalTtlMs()).toBe(900_000);
    for (const [configured, expected] of [["0", 900_000], ["-1", 900_000], ["nonsense", 900_000], ["1000", 60_000], ["999999999999", 86_400_000], ["120000", 120_000]] as const) {
      process.env.TRACE_APPROVAL_TTL_MS = configured;
      expect(approvalTtlMs()).toBe(expected);
    }
  });
});
