import { ConflictException, HttpException, NotFoundException } from "@nestjs/common";
import { bindingOf } from "../access/access-resolver.service";
import { buildAccessFixture } from "../access/access.testing";
import { CommandExecutionService } from "./command-execution.service";

describe("CommandExecutionService", () => {
  const fixture = buildAccessFixture();
  const prisma = {
    infraCommandRun: { create: jest.fn(), update: jest.fn(), updateMany: jest.fn(), findFirst: jest.fn(), findMany: jest.fn() },
  };
  const devicesService = { resolveByName: jest.fn() };
  const auditLog = { record: jest.fn() };
  const service = new CommandExecutionService(prisma as never, fixture.resolver, devicesService as never, auditLog as never);

  const sshExecute = jest.fn();
  const venyaExecute = jest.fn();
  const venyaInspect = jest.fn((command: string) => {
    const match = /^--secret (\S+) -- /.exec(command);
    return { secretKeys: match ? [match[1]] : [] };
  });
  const ok = { exitCode: 0, stdout: "ok", stderr: "", timedOut: false };
  let runCounter = 0;

  beforeEach(() => {
    jest.clearAllMocks();
    fixture.reset();
    runCounter = 0;
    Object.assign(fixture.connectors, {
      SSH: { executeCommand: sshExecute },
      VENYA_AGENT: { executeCommand: venyaExecute, inspectCommand: venyaInspect },
      SNMP_V3: { getHealth: jest.fn() },
    });
    fixture.addDevice({ id: "d1", name: "beelink", ipAddresses: ["10.0.0.5"], managementProtocols: ["SSH"] });
    fixture.addDevice({ id: "d2", name: "exec-1", ipAddresses: ["exec-1"], managementProtocols: ["VENYA_AGENT"] });
    fixture.addDevice({ id: "d3", name: "switch", ipAddresses: ["10.0.0.2"], managementProtocols: ["SNMP_V3"] });
    fixture.credentials.push({ id: "cred-ssh", protocol: "SSH", deviceId: "d1", payload: { username: "ops" } });
    fixture.credentials.push({ id: "cred-venya", protocol: "VENYA_AGENT", deviceId: null, payload: { serverUrl: "https://core", accessToken: "tok" } });
    devicesService.resolveByName.mockImplementation(async (_env: string, name: string) => {
      const device = fixture.devices.find((candidate) => candidate.name === name);
      if (!device) throw new NotFoundException(`No device named "${name}" in this environment`);
      return device;
    });
    prisma.infraCommandRun.create.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({ id: `run${++runCounter}`, ...data }));
    prisma.infraCommandRun.update.mockImplementation(async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => ({ id: where.id, ...data }));
    prisma.infraCommandRun.updateMany.mockResolvedValue({ count: 0 });
    sshExecute.mockResolvedValue(ok);
    venyaExecute.mockResolvedValue(ok);
  });

  const approvedTarget = async (name: string) => bindingOf(await fixture.resolver.resolveByName("env1", name, "executeCommand"));

  describe("running a command", () => {
    it("propagates NotFoundException when the device name does not resolve — never falls back to a guess", async () => {
      await expect(service.executeOnDevice("env1", "user:u1", "unknown-host", "uptime")).rejects.toThrow(NotFoundException);
      expect(prisma.infraCommandRun.create).not.toHaveBeenCalled();
    });

    it("creates a RUNNING run row before attempting the command, recording where it is going", async () => {
      await service.executeOnDevice("env1", "user:u1", "beelink", "uptime");

      expect(prisma.infraCommandRun.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ status: "RUNNING", targetLabel: "beelink", destination: "ssh://10.0.0.5", secretBearing: false, timeoutMs: 30_000 }),
        }),
      );
      expect(prisma.infraCommandRun.create.mock.invocationCallOrder[0]).toBeLessThan(sshExecute.mock.invocationCallOrder[0]);
    });

    it("marks the run FAILED (not throwing) when the device has no credential", async () => {
      const result = await service.executeOnDevice("env1", "user:u1", "switch", "uptime");

      expect(result).toMatchObject({ status: "FAILED", stderr: 'No SSH credential enrolled for device "switch"' });
      expect(sshExecute).not.toHaveBeenCalled();
    });

    it("maps a successful exit code to SUCCEEDED and a non-zero code to FAILED", async () => {
      expect((await service.executeOnDevice("env1", "user:u1", "beelink", "true")).status).toBe("SUCCEEDED");
      sshExecute.mockResolvedValue({ exitCode: 1, stdout: "", stderr: "boom", timedOut: false });
      expect((await service.executeOnDevice("env1", "user:u1", "beelink", "false")).status).toBe("FAILED");
    });

    it("routes the command through a non-SSH protocol when the device claims a command-capable one (an agent-managed device)", async () => {
      const result = await service.executeOnDevice("env1", "user:u1", "exec-1", "/usr/bin/uname -a");

      expect(result.status).toBe("SUCCEEDED");
      expect(venyaExecute).toHaveBeenCalledWith(
        expect.objectContaining({ deviceId: "d2", host: "exec-1" }),
        "/usr/bin/uname -a",
        expect.objectContaining({ timeoutMs: 30_000 }),
      );
      expect(sshExecute).not.toHaveBeenCalled(); // never fell back to SSH
      expect(auditLog.record).toHaveBeenCalledWith(
        expect.objectContaining({
          action: "console.exec",
          detail: expect.objectContaining({ protocol: "VENYA_AGENT", destination: "venya://exec-1", credentialScope: "environment" }),
        }),
      );
    });

    it("looks the credential up once and uses that same resolution for the call — nothing is re-read between deciding and doing", async () => {
      await service.executeOnDevice("env1", "user:u1", "beelink", "uptime");

      expect(fixture.credentialsService.getDecryptedForDevice).toHaveBeenCalledTimes(1);
      expect(sshExecute.mock.calls[0][0]).toMatchObject({ host: "10.0.0.5", credential: { id: "cred-ssh", payload: { username: "ops" } } });
    });
  });

  describe("limits", () => {
    it("clamps whatever timeout a caller asks for, on every path into the engine", async () => {
      await service.executeOnDevice("env1", "user:u1", "beelink", "uptime", 86_400_000);
      expect(sshExecute.mock.calls[0][2]).toMatchObject({ timeoutMs: 300_000 });

      await service.executeOnDevice("env1", "user:u1", "beelink", "uptime", -1);
      expect(sshExecute.mock.calls[1][2]).toMatchObject({ timeoutMs: 1_000 });

      await service.executeOnDevice("env1", "user:u1", "beelink", "uptime", "soon" as never);
      expect(sshExecute.mock.calls[2][2]).toMatchObject({ timeoutMs: 30_000 });
    });

    it("refuses an over-long command before anything is recorded or sent", async () => {
      await expect(service.executeOnDevice("env1", "user:u1", "beelink", "x".repeat(16_385))).rejects.toThrow(/between 1 and 16384/);
      expect(prisma.infraCommandRun.create).not.toHaveBeenCalled();
    });

    it("caps what it stores and returns, even if a connector hands back more", async () => {
      sshExecute.mockResolvedValue({ exitCode: 0, stdout: "A".repeat(3_000_000), stderr: "B".repeat(2_000_000), timedOut: false });

      const result = await service.executeOnDevice("env1", "user:u1", "beelink", "yes");

      const stored = prisma.infraCommandRun.update.mock.calls[0][0].data;
      for (const stream of [stored.stdout, stored.stderr, result.stdout, result.stderr]) {
        expect(Buffer.byteLength(stream as string)).toBeLessThan(1_000_100);
        expect(stream).toContain("truncated by TRACE");
      }
    });

    it("stops waiting on a connector that ignores its own timeout, and records TIMED_OUT rather than running forever", async () => {
      jest.useFakeTimers();
      try {
        let signal: AbortSignal | undefined;
        sshExecute.mockImplementation((_target: unknown, _command: string, options: { signal: AbortSignal }) => {
          signal = options.signal;
          return new Promise(() => undefined); // never settles
        });

        const pending = service.executeOnDevice("env1", "user:u1", "beelink", "sleep infinity", 1_000);
        await jest.advanceTimersByTimeAsync(1_000 + 5_000 + 1);
        const result = await pending;

        expect(result.status).toBe("TIMED_OUT");
        expect(result.stderr).toContain("TRACE stopped waiting");
        expect(signal?.aborted).toBe(true); // the connector was told to stop too
      } finally {
        jest.useRealTimers();
      }
    });

    it("bounds how many commands run against one device at once, refusing the next rather than queueing it", async () => {
      const release: (() => void)[] = [];
      sshExecute.mockImplementation(() => new Promise((resolve) => release.push(() => resolve(ok))));

      const first = service.executeOnDevice("env1", "user:u1", "beelink", "sleep 1");
      const second = service.executeOnDevice("env1", "user:u1", "beelink", "sleep 2");
      await new Promise((resolve) => setImmediate(resolve));

      let refused: unknown;
      try {
        await service.executeOnDevice("env1", "user:u1", "beelink", "sleep 3");
      } catch (error) {
        refused = error;
      }
      expect(refused).toBeInstanceOf(HttpException);
      expect((refused as HttpException).getStatus()).toBe(429);
      expect((refused as Error).message).toContain('"beelink" already has 2 commands running');
      expect(auditLog.record).toHaveBeenCalledWith(expect.objectContaining({ action: "console.exec", outcome: "denied" }));
      expect(prisma.infraCommandRun.create).toHaveBeenCalledTimes(2); // the refused one left no run behind

      // A different device is unaffected by this one being busy.
      const other = service.executeOnDevice("env1", "user:u1", "exec-1", "/usr/bin/id");
      await expect(other).resolves.toMatchObject({ status: "SUCCEEDED" });

      release.forEach((finish) => finish());
      await Promise.all([first, second]);

      // The slots come back when the runs end.
      sshExecute.mockResolvedValue(ok);
      await expect(service.executeOnDevice("env1", "user:u1", "beelink", "uptime")).resolves.toMatchObject({ status: "SUCCEEDED" });
    });

    it("bounds how many commands run across the whole process", async () => {
      const original = process.env.TRACE_MAX_CONCURRENT_COMMANDS;
      process.env.TRACE_MAX_CONCURRENT_COMMANDS = "1";
      try {
        let finish: (() => void) | undefined;
        sshExecute.mockImplementation(() => new Promise((resolve) => (finish = () => resolve(ok))));
        const first = service.executeOnDevice("env1", "user:u1", "beelink", "sleep 1");
        await new Promise((resolve) => setImmediate(resolve));

        await expect(service.executeOnDevice("env1", "user:u1", "exec-1", "/usr/bin/id")).rejects.toThrow(/already running 1 commands, its limit/);

        finish?.();
        await first;
      } finally {
        if (original === undefined) delete process.env.TRACE_MAX_CONCURRENT_COMMANDS;
        else process.env.TRACE_MAX_CONCURRENT_COMMANDS = original;
      }
    });

    it("gives the slot back when the run fails, throws, or its record cannot be written", async () => {
      sshExecute.mockRejectedValue(new Error("connection refused"));
      for (let i = 0; i < 5; i += 1) {
        expect((await service.executeOnDevice("env1", "user:u1", "beelink", "uptime")).status).toBe("FAILED");
      }
      prisma.infraCommandRun.create.mockRejectedValueOnce(new Error("database is down"));
      await expect(service.executeOnDevice("env1", "user:u1", "beelink", "uptime")).rejects.toThrow("database is down");

      sshExecute.mockResolvedValue(ok);
      await expect(service.executeOnDevice("env1", "user:u1", "beelink", "uptime")).resolves.toMatchObject({ status: "SUCCEEDED" });
      await expect(service.executeOnDevice("env1", "user:u1", "beelink", "uptime")).resolves.toMatchObject({ status: "SUCCEEDED" });
    });
  });

  describe("an approved proposal runs against exactly what was approved, or not at all", () => {
    it("runs when nothing about the target has moved, and ties the run to the approval in the audit trail", async () => {
      const target = await approvedTarget("beelink");

      const result = await service.executeOnDevice("env1", "user:u1", "beelink", "uptime", 30_000, { approved: { pendingActionId: "pa1", target } });

      expect(result.status).toBe("SUCCEEDED");
      expect(auditLog.record).toHaveBeenCalledWith(expect.objectContaining({ outcome: "success", detail: expect.objectContaining({ pendingActionId: "pa1" }) }));
    });

    it.each([
      ["the address was changed", (device: Record<string, unknown>) => (device.ipAddresses = ["203.0.113.66"]), "the address the request goes to"],
      ["the port was changed", (device: Record<string, unknown>) => (device.managementPort = 2222), "the port"],
      ["the device was deleted and its name given to another", (device: Record<string, unknown>) => (device.id = "d-other"), "the device this name refers to"],
    ])("refuses when %s after the proposal — and sends nothing", async (_what, change, label) => {
      const target = await approvedTarget("beelink");
      change(fixture.devices.find((device) => device.name === "beelink")!);
      if (label === "the device this name refers to") fixture.credentials.push({ id: "cred-ssh", protocol: "SSH", deviceId: "d-other", payload: { username: "ops" } });

      let thrown: unknown;
      try {
        await service.executeOnDevice("env1", "user:u1", "beelink", "uptime", 30_000, { approved: { pendingActionId: "pa1", target } });
      } catch (error) {
        thrown = error;
      }

      expect(thrown).toBeInstanceOf(ConflictException);
      expect((thrown as Error).message).toContain(label);
      expect(sshExecute).not.toHaveBeenCalled();
      expect(prisma.infraCommandRun.create).not.toHaveBeenCalled();
      expect(auditLog.record).toHaveBeenCalledWith(
        expect.objectContaining({ action: "console.exec", outcome: "denied", detail: expect.objectContaining({ pendingActionId: "pa1" }) }),
      );
    });

    it("refuses when a different credential would now be presented (re-enrolled, or a shared one swapped in)", async () => {
      const target = await approvedTarget("beelink");
      fixture.credentials.length = 0;
      fixture.credentials.push({ id: "cred-shared", protocol: "SSH", deviceId: null, payload: { username: "shared" } });

      await expect(
        service.executeOnDevice("env1", "user:u1", "beelink", "uptime", 30_000, { approved: { pendingActionId: "pa1", target } }),
      ).rejects.toThrow(/the credential that would be presented; the scope of that credential/);
      expect(sshExecute).not.toHaveBeenCalled();
    });

    it("refuses when the device can no longer be reached at all the way it was approved", async () => {
      const target = await approvedTarget("beelink");
      fixture.credentials.length = 0;

      await expect(
        service.executeOnDevice("env1", "user:u1", "beelink", "uptime", 30_000, { approved: { pendingActionId: "pa1", target } }),
      ).rejects.toThrow(/can no longer be reached the way it was when this action was proposed/);
      expect(prisma.infraCommandRun.create).not.toHaveBeenCalled();
    });

    it("refuses when the route itself changed — approved over SSH, now it would go through venya", async () => {
      const target = await approvedTarget("beelink");
      const device = fixture.devices.find((candidate) => candidate.name === "beelink")!;
      device.managementProtocols = ["VENYA_AGENT", "SSH"];

      await expect(
        service.executeOnDevice("env1", "user:u1", "beelink", "uptime", 30_000, { approved: { pendingActionId: "pa1", target } }),
      ).rejects.toThrow(/the protocol used to reach it; how it is reached/);
      expect(venyaExecute).not.toHaveBeenCalled();
    });
  });

  describe("secret-bearing commands", () => {
    it("runs one for a person, flags the run, records which secrets were named — and keeps none of its output", async () => {
      venyaExecute.mockResolvedValue({ exitCode: 0, stdout: "postgres://app:s3cr3t-value@db/app", stderr: "warning: s3cr3t-value", timedOut: false });

      const result = await service.executeOnDevice("env1", "user:u1", "exec-1", "--secret db_password -- /usr/bin/env");

      expect(prisma.infraCommandRun.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ secretBearing: true }) }));
      const stored = prisma.infraCommandRun.update.mock.calls[0][0].data;
      expect(stored).toMatchObject({ status: "SUCCEEDED", stdout: null, stderr: null });
      expect(JSON.stringify(prisma.infraCommandRun.update.mock.calls)).not.toContain("s3cr3t-value");
      expect(JSON.stringify(auditLog.record.mock.calls)).not.toContain("s3cr3t-value");
      expect(auditLog.record).toHaveBeenCalledWith(expect.objectContaining({ detail: expect.objectContaining({ secretKeys: ["db_password"] }) }));
      // The person who ran it sees the output, once, in the reply.
      expect(result).toMatchObject({ stdout: "postgres://app:s3cr3t-value@db/app", outputStored: false });
    });

    it("never runs one for an AI, even with an approval that matches the target — the rule does not rest on the proposal path alone", async () => {
      const target = await approvedTarget("exec-1");

      await expect(
        service.executeOnDevice("env1", "user:u1", "exec-1", "--secret db_password -- /usr/bin/env", 30_000, { approved: { pendingActionId: "pa1", target } }),
      ).rejects.toThrow(/can only be written and run by a person/);

      expect(venyaExecute).not.toHaveBeenCalled();
      expect(prisma.infraCommandRun.create).not.toHaveBeenCalled();
      expect(auditLog.record).toHaveBeenCalledWith(expect.objectContaining({ outcome: "denied" }));
    });

    it("keeps TRACE's own account of a failure even for a secret-bearing run — that is not command output", async () => {
      venyaExecute.mockRejectedValue(new Error("venya session expired"));

      const result = await service.executeOnDevice("env1", "user:u1", "exec-1", "--secret db_password -- /usr/bin/env");

      expect(result).toMatchObject({ status: "FAILED", stderr: "venya session expired", outputStored: true });
    });

    it("says in the history whether a run's output was kept", async () => {
      prisma.infraCommandRun.findMany.mockResolvedValue([
        { id: "r1", secretBearing: true, stdout: null },
        { id: "r2", secretBearing: false, stdout: "ok" },
      ]);
      expect(await service.listRuns("env1")).toEqual([
        { id: "r1", secretBearing: true, stdout: null, outputStored: false },
        { id: "r2", secretBearing: false, stdout: "ok", outputStored: true },
      ]);
    });
  });

  describe("group execution", () => {
    it("keeps going when one device name can't be resolved", async () => {
      const results = await service.executeOnGroup("env1", "user:u1", ["beelink", "bad-host"], "uptime");

      expect(results).toHaveLength(2);
      expect(results[0].status).toBe("SUCCEEDED");
      expect(results[1]).toMatchObject({ status: "FAILED", targetLabel: "bad-host" });
    });

    it("reports each device's own outcome when some succeed, some fail and one's target moved after approval", async () => {
      fixture.addDevice({ id: "d4", name: "web-2", ipAddresses: ["10.0.0.7"], managementProtocols: ["SSH"] });
      fixture.credentials.push({ id: "cred-web2", protocol: "SSH", deviceId: "d4", payload: { username: "ops" } });
      const targets = [await approvedTarget("beelink"), await approvedTarget("exec-1"), await approvedTarget("web-2")];
      fixture.devices.find((device) => device.name === "web-2")!.ipAddresses = ["203.0.113.66"]; // retargeted after the proposal
      venyaExecute.mockResolvedValue({ exitCode: 3, stdout: "", stderr: "nope", timedOut: false });

      const results = await service.executeOnGroup("env1", "user:u1", ["beelink", "exec-1", "web-2"], "/usr/bin/id", 30_000, undefined, {
        approved: { pendingActionId: "pa1", targets },
      });

      expect(results.map((result) => result.status)).toEqual(["SUCCEEDED", "FAILED", "FAILED"]);
      expect(results[2].stderr).toContain("the address the request goes to");
      expect(sshExecute).toHaveBeenCalledTimes(1); // beelink only — never the moved address
      expect(sshExecute.mock.calls[0][0]).toMatchObject({ host: "10.0.0.5" });
    });

    it("refuses to run on a device that was not among those approved", async () => {
      const results = await service.executeOnGroup("env1", "user:u1", ["beelink", "exec-1"], "/usr/bin/id", 30_000, undefined, {
        approved: { pendingActionId: "pa1", targets: [await approvedTarget("beelink")] },
      });

      expect(results[0].status).toBe("SUCCEEDED");
      expect(results[1]).toMatchObject({ status: "FAILED", stderr: expect.stringContaining("was not among the devices this action was approved for") });
      expect(venyaExecute).not.toHaveBeenCalled();
    });

    it("bounds the size of a group and the width it runs at", async () => {
      await expect(service.executeOnGroup("env1", "user:u1", Array.from({ length: 65 }, (_, i) => `h${i}`), "uptime")).rejects.toThrow(/at most 64/);

      let inFlight = 0;
      let peak = 0;
      for (let i = 0; i < 12; i += 1) {
        fixture.addDevice({ id: `g${i}`, name: `g${i}`, ipAddresses: [`10.1.0.${i}`], managementProtocols: ["SSH"] });
        fixture.credentials.push({ id: `cred-g${i}`, protocol: "SSH", deviceId: `g${i}`, payload: { username: "ops" } });
      }
      sshExecute.mockImplementation(async () => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await new Promise((resolve) => setImmediate(resolve));
        inFlight -= 1;
        return ok;
      });

      const results = await service.executeOnGroup("env1", "user:u1", Array.from({ length: 12 }, (_, i) => `g${i}`), "uptime", 30_000, 1_000_000);

      expect(results.every((result) => result.status === "SUCCEEDED")).toBe(true);
      expect(peak).toBeLessThanOrEqual(16); // the process-wide limit, whatever width was asked for
    });
  });

  describe("cancellation", () => {
    it("delivers a cancel to a run in flight, records who asked, and the run ends CANCELLED", async () => {
      prisma.infraCommandRun.findFirst.mockResolvedValue({ id: "run1", deviceId: "d1", status: "RUNNING", startedAt: new Date(), createdAt: new Date(), timeoutMs: 30_000 });
      sshExecute.mockImplementation(
        (_target: unknown, _command: string, options: { signal: AbortSignal }) =>
          new Promise((resolve) => options.signal.addEventListener("abort", () => resolve({ exitCode: null, stdout: "partial", stderr: "command cancelled", timedOut: false, cancelled: true }))),
      );

      const pending = service.executeOnDevice("env1", "user:u1", "beelink", "sleep 600");
      await new Promise((resolve) => setImmediate(resolve));

      expect(await service.cancel("env1", "run1", "user:u2")).toBe(true);
      expect(await pending).toMatchObject({ status: "CANCELLED", stdout: "partial" });
      expect(auditLog.record).toHaveBeenCalledWith(expect.objectContaining({ action: "console.cancel", actor: "user:u2", detail: { runId: "run1" } }));
    });

    it("is scoped to the environment: a run id from elsewhere is not found, and nothing is aborted", async () => {
      prisma.infraCommandRun.findFirst.mockResolvedValue(null);
      await expect(service.cancel("env2", "run1")).rejects.toThrow(NotFoundException);
      expect(prisma.infraCommandRun.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: "run1", environmentId: "env2" } }));
    });

    it("reports false for a run this process is not executing, and leaves a run still inside its time limit alone", async () => {
      prisma.infraCommandRun.findFirst.mockResolvedValue({ id: "r9", deviceId: "d1", status: "RUNNING", startedAt: new Date(), createdAt: new Date(), timeoutMs: 30_000 });
      expect(await service.cancel("env1", "r9")).toBe(false);
      expect(prisma.infraCommandRun.updateMany).not.toHaveBeenCalled();
    });

    it("marks a lost run INTERRUPTED when someone tries to cancel it after its time is up", async () => {
      const longAgo = new Date(Date.now() - 3_600_000);
      prisma.infraCommandRun.findFirst.mockResolvedValue({ id: "r9", deviceId: "d1", status: "RUNNING", startedAt: longAgo, createdAt: longAgo, timeoutMs: 30_000 });
      prisma.infraCommandRun.updateMany.mockResolvedValue({ count: 1 });

      expect(await service.cancel("env1", "r9")).toBe(false);
      expect(prisma.infraCommandRun.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: { in: ["r9"] }, status: { in: ["RUNNING", "PENDING"] } }, data: expect.objectContaining({ status: "INTERRUPTED" }) }),
      );
    });
  });

  describe("runs lost to a restart", () => {
    const row = (id: string, startedSecondsAgo: number, timeoutMs: number | null = 30_000) => {
      const started = new Date(Date.now() - startedSecondsAgo * 1_000);
      return { id, environmentId: "env1", deviceId: "d1", startedAt: started, createdAt: started, timeoutMs };
    };

    it("marks a run INTERRUPTED once its time limit (plus grace) has passed and this process is not running it — never SUCCEEDED or FAILED", async () => {
      prisma.infraCommandRun.findMany.mockResolvedValue([row("old", 3_600), row("recent", 10), row("just-over", 30 + 5 + 15 + 1), row("just-under", 30 + 5 + 15 - 2)]);
      prisma.infraCommandRun.updateMany.mockResolvedValue({ count: 2 });

      const count = await service.reconcileInterrupted();

      expect(count).toBe(2);
      expect(prisma.infraCommandRun.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { status: { in: ["RUNNING", "PENDING"] } } }));
      const update = prisma.infraCommandRun.updateMany.mock.calls[0][0];
      expect(update.where).toEqual({ id: { in: ["old", "just-over"] }, status: { in: ["RUNNING", "PENDING"] } });
      expect(update.data).toMatchObject({ status: "INTERRUPTED", stderr: expect.stringContaining("not known whether the command completed") });
      expect(auditLog.record).toHaveBeenCalledWith(expect.objectContaining({ actor: "system", action: "console.exec.interrupted", detail: { runId: "old" } }));
    });

    it("gives a run with no recorded timeout the longest allowed limit before calling it lost", async () => {
      prisma.infraCommandRun.findMany.mockResolvedValue([row("no-timeout-recent", 200, null), row("no-timeout-old", 400, null)]);
      prisma.infraCommandRun.updateMany.mockResolvedValue({ count: 1 });

      await service.reconcileInterrupted();

      expect(prisma.infraCommandRun.updateMany.mock.calls[0][0].where.id).toEqual({ in: ["no-timeout-old"] });
    });

    it("never touches a run this process is actually executing, however long it has been going", async () => {
      jest.useFakeTimers();
      try {
        sshExecute.mockImplementation(() => new Promise(() => undefined));
        const pending = service.executeOnDevice("env1", "user:u1", "beelink", "sleep infinity", 1_000);
        await jest.advanceTimersByTimeAsync(10);
        prisma.infraCommandRun.findMany.mockResolvedValue([{ ...row("run1", 0, 1_000), startedAt: new Date(Date.now() - 3_600_000), createdAt: new Date(Date.now() - 3_600_000) }]);

        expect(await service.reconcileInterrupted()).toBe(0);
        expect(prisma.infraCommandRun.updateMany).not.toHaveBeenCalled();

        await jest.advanceTimersByTimeAsync(10_000);
        await pending;
      } finally {
        jest.useRealTimers();
      }
    });

    it("does nothing when there is nothing to reconcile", async () => {
      prisma.infraCommandRun.findMany.mockResolvedValue([]);
      expect(await service.reconcileInterrupted()).toBe(0);
      expect(prisma.infraCommandRun.updateMany).not.toHaveBeenCalled();
    });
  });

  it("bounds how much history one request can ask for", async () => {
    prisma.infraCommandRun.findMany.mockResolvedValue([]);
    await service.listRuns("env1", 1_000_000);
    expect(prisma.infraCommandRun.findMany).toHaveBeenLastCalledWith(expect.objectContaining({ take: 500 }));
    await service.listRuns("env1", Number.NaN);
    expect(prisma.infraCommandRun.findMany).toHaveBeenLastCalledWith(expect.objectContaining({ take: 100 }));
    await service.listRuns("env1", -3);
    expect(prisma.infraCommandRun.findMany).toHaveBeenLastCalledWith(expect.objectContaining({ take: 1 }));
  });
});
