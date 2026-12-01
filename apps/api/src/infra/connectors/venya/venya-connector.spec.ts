import { InfraManagementProtocol, InfraOnlineState } from "@prisma/client";
import { ConnectorError, type ConnectorTarget } from "../connector.types";
import {
  VenyaAbortedError,
  VenyaResponseTooLargeError,
  VenyaSessionExpiredError,
  VenyaTimeoutError,
  VenyaUnreachableError,
  type VenyaClient,
} from "./venya-client";
import { parseVenyaCommand, VenyaConnector } from "./venya-connector";
import type { VenyaSessionRegistry } from "./venya-session.registry";

type MockClient = { listExecutors: jest.Mock; runCommand: jest.Mock; createSession: jest.Mock; execute: jest.Mock; getServerUrl: jest.Mock };

/** By default: venya lists "web-1" as an active, heartbeating executor
 * and hands out an execution session. Tests override what they exercise. */
const mockClient = (): MockClient => ({
  listExecutors: jest.fn().mockImplementation(() => Promise.resolve([executor()])),
  runCommand: jest.fn(),
  createSession: jest.fn().mockResolvedValue("sess-1"),
  execute: jest.fn(),
  getServerUrl: jest.fn().mockReturnValue("https://core"),
});

const connectorWith = (client: MockClient) => {
  const sessions = { clientFor: jest.fn().mockReturnValue(client as unknown as VenyaClient) };
  return { connector: new VenyaConnector(sessions as unknown as VenyaSessionRegistry), sessions };
};

const target = (overrides: Partial<ConnectorTarget> = {}): ConnectorTarget => ({
  deviceId: "dev-1",
  host: "web-1",
  credential: { protocol: InfraManagementProtocol.VENYA_AGENT, payload: { serverUrl: "https://core", accessToken: "tok" } },
  ...overrides,
});

const executor = (overrides: Record<string, unknown> = {}) => ({
  id: "web-1",
  hostname: "web-1",
  online: true,
  last_heartbeat: "2026-11-28T00:00:00Z",
  status: "active",
  ...overrides,
});

describe("VenyaConnector", () => {
  it("declares only what it implements — no getMetrics, and a one-name diagnostic catalog", () => {
    const { connector } = connectorWith(mockClient());

    expect(connector.protocol).toBe(InfraManagementProtocol.VENYA_AGENT);
    expect(connector.getCapabilities().sort()).toEqual(["executeCommand", "getHealth", "runDiagnostic"]);
    expect(connector.getSupportedDiagnostics()).toEqual(["os_info"]);
    expect("getMetrics" in connector).toBe(false);
  });

  it("resolves the shared session from the stored credential and the executor id from the device address", async () => {
    const client = mockClient();
    client.listExecutors.mockResolvedValue([executor()]);
    const { connector, sessions } = connectorWith(client);

    await connector.getHealth(target());

    expect(sessions.clientFor).toHaveBeenCalledWith({ serverUrl: "https://core", accessToken: "tok", caCertPath: undefined, credentialId: undefined });
  });

  it("identifies the session by the credential row it was decrypted from", async () => {
    const client = mockClient();
    const { connector, sessions } = connectorWith(client);

    await connector.getHealth(target({ credential: { id: "cred-9", protocol: InfraManagementProtocol.VENYA_AGENT, payload: { serverUrl: "https://core", accessToken: "tok" } } }));

    expect(sessions.clientFor).toHaveBeenCalledWith(expect.objectContaining({ credentialId: "cred-9" }));
  });

  describe("getHealth", () => {
    const healthOf = async (client: MockClient, t = target()) => connectorWith(client).connector.getHealth(t);

    it("reports ONLINE for a heartbeating executor", async () => {
      const client = mockClient();
      client.listExecutors.mockResolvedValue([executor()]);

      expect((await healthOf(client)).onlineState).toBe(InfraOnlineState.ONLINE);
    });

    it("reports OFFLINE when venya says the executor stopped heartbeating", async () => {
      const client = mockClient();
      client.listExecutors.mockResolvedValue([executor({ online: false })]);

      const health = await healthOf(client);
      expect(health.onlineState).toBe(InfraOnlineState.OFFLINE);
      expect(health.detail).toContain("no heartbeat since");
    });

    it("reports OFFLINE for an executor revoked in venya, even if it is still heartbeating", async () => {
      const client = mockClient();
      client.listExecutors.mockResolvedValue([executor({ status: "revoked" })]);

      const health = await healthOf(client);
      expect(health.onlineState).toBe(InfraOnlineState.OFFLINE);
      expect(health.detail).toContain("revoked");
    });

    it("reports OFFLINE for an executor venya has deactivated, even though it is still heartbeating", async () => {
      const client = mockClient();
      client.listExecutors.mockResolvedValue([executor({ status: "inactive", online: true })]);

      expect(await healthOf(client)).toMatchObject({ onlineState: InfraOnlineState.OFFLINE, detail: "executor is inactive in venya" });
    });

    it("shares one executor list between health checks made close together", async () => {
      const client = mockClient();
      await healthOf(client);

      expect(client.listExecutors).toHaveBeenCalledWith(expect.objectContaining({ maxAgeMs: expect.any(Number) }));
      expect(client.listExecutors.mock.calls[0][0].maxAgeMs).toBeGreaterThan(0);
    });

    it("reports UNKNOWN (not OFFLINE) for an executor venya doesn't know", async () => {
      const client = mockClient();
      client.listExecutors.mockResolvedValue([executor({ id: "someone-else" })]);

      expect((await healthOf(client)).onlineState).toBe(InfraOnlineState.UNKNOWN);
    });

    it("reports UNKNOWN with the re-authenticate message when the venya session has expired — never OFFLINE", async () => {
      const client = mockClient();
      client.listExecutors.mockRejectedValue(new VenyaSessionExpiredError());

      const health = await healthOf(client);
      expect(health.onlineState).toBe(InfraOnlineState.UNKNOWN);
      expect(health.detail).toContain("re-authenticate");
    });

    it("reports UNKNOWN when the venya core itself is unreachable", async () => {
      const client = mockClient();
      client.listExecutors.mockRejectedValue(new VenyaUnreachableError("ECONNREFUSED"));

      const health = await healthOf(client);
      expect(health.onlineState).toBe(InfraOnlineState.UNKNOWN);
      expect(health.detail).toContain("unreachable");
    });

    it("reports UNKNOWN when no venya session is connected at all", async () => {
      const health = await healthOf(mockClient(), target({ credential: undefined }));

      expect(health.onlineState).toBe(InfraOnlineState.UNKNOWN);
      expect(health.detail).toContain("connect venya");
    });
  });

  describe("runDiagnostic", () => {
    it("runs os_info as ONE absolute-path binary with no secrets, and labels where the output came from", async () => {
      const client = mockClient();
      client.runCommand.mockResolvedValue({ exit_code: 0, stdout: "Linux sbx 6.8.0", stderr: "", masked_count: 0 });

      const result = await connectorWith(client).connector.runDiagnostic(target(), "os_info");

      expect(client.runCommand).toHaveBeenCalledWith("web-1", "/usr/bin/uname -a", [], expect.objectContaining({ timeoutMs: expect.any(Number) }));
      const [, command, secretKeys] = client.runCommand.mock.calls[0];
      expect(command).not.toMatch(/[;&|<>$`]/); // venya rejects shell chaining structurally
      expect(secretKeys).toEqual([]);
      expect(result.name).toBe("os_info");
      expect(result.output).toContain("sandboxed execution environment");
      expect(result.output).toContain("Linux sbx 6.8.0");
    });

    it("answers a repeated ask from the recent result instead of starting another sandbox", async () => {
      const client = mockClient();
      client.runCommand.mockResolvedValue({ exit_code: 0, stdout: "Linux sbx 6.8.0", stderr: "", masked_count: 0 });
      const { connector } = connectorWith(client);

      const first = await connector.runDiagnostic(target(), "os_info");
      const second = await connector.runDiagnostic(target(), "os_info");
      await connector.runDiagnostic(target({ host: "web-1" }), "os_info");

      expect(client.runCommand).toHaveBeenCalledTimes(1);
      expect(second).toBe(first);
    });

    it("does not reuse a failed run, and says the command failed", async () => {
      const client = mockClient();
      client.runCommand.mockResolvedValue({ exit_code: 127, stdout: "", stderr: "not found", masked_count: 0 });
      const { connector } = connectorWith(client);

      const result = await connector.runDiagnostic(target(), "os_info");
      await connector.runDiagnostic(target(), "os_info");

      expect(result.output).toContain("exited with status 127");
      expect(client.runCommand).toHaveBeenCalledTimes(2);
    });

    it("runs no diagnostic on an executor venya doesn't list as active", async () => {
      const client = mockClient();
      client.listExecutors.mockResolvedValue([executor({ status: "revoked" })]);

      await expect(connectorWith(client).connector.runDiagnostic(target(), "os_info")).rejects.toThrow(/revoked in venya/);
      expect(client.runCommand).not.toHaveBeenCalled();
    });

    it("refuses a diagnostic outside its declared catalog", async () => {
      const client = mockClient();

      await expect(connectorWith(client).connector.runDiagnostic(target(), "process_list")).rejects.toBeInstanceOf(ConnectorError);
      expect(client.runCommand).not.toHaveBeenCalled();
    });
  });

  describe("executeCommand", () => {
    const run = (client: MockClient, command: string, options: { timeoutMs: number; signal?: AbortSignal } = { timeoutMs: 30_000 }) =>
      connectorWith(client).connector.executeCommand(target(), command, options);

    it("passes a plain command through with the caller's timeout and no secrets", async () => {
      const client = mockClient();
      client.execute.mockResolvedValue({ exit_code: 3, stdout: "out", stderr: "err", masked_count: 0 });

      const result = await run(client, "/usr/bin/whoami", { timeoutMs: 12_345 });

      expect(client.createSession).toHaveBeenCalledWith("web-1", [], expect.objectContaining({ timeoutMs: expect.any(Number) }));
      expect(client.execute).toHaveBeenCalledWith("web-1", "sess-1", "/usr/bin/whoami", expect.objectContaining({ timeoutMs: expect.any(Number) }));
      // One deadline across every step — no step is given more than the caller's budget.
      for (const call of [...client.createSession.mock.calls, ...client.execute.mock.calls]) {
        expect((call.at(-1) as { timeoutMs: number }).timeoutMs).toBeLessThanOrEqual(12_345);
      }
      expect(result).toEqual({ exitCode: 3, stdout: "out", stderr: "err", timedOut: false });
    });

    it("names requested secrets to venya (venya CLI syntax) and notes a redaction without revealing anything", async () => {
      const client = mockClient();
      client.execute.mockResolvedValue({ exit_code: 0, stdout: "[REDACTED:7]", stderr: "", masked_count: 1 });

      const result = await run(client, "--secret web3-ssh -- /usr/bin/sshpass -f /run/secrets/venya/7 /usr/bin/ssh bot@10.0.0.7 /usr/bin/uptime");

      expect(client.createSession).toHaveBeenCalledWith("web-1", ["web3-ssh"], expect.anything());
      expect(client.execute).toHaveBeenCalledWith("web-1", "sess-1", "/usr/bin/sshpass -f /run/secrets/venya/7 /usr/bin/ssh bot@10.0.0.7 /usr/bin/uptime", expect.anything());
      expect(result.stderr).toBe("[venya redacted 1 secret occurrence from this output]");
    });

    it("bounds each output stream, cutting on a character boundary and saying that it did", async () => {
      const client = mockClient();
      // 3-byte characters, so a byte-budget cut lands mid-character.
      client.execute.mockResolvedValue({ exit_code: 0, stdout: "€".repeat(400_000), stderr: "short", masked_count: 0 });

      const result = await run(client, "/usr/bin/cat /var/log/huge.log");

      expect(Buffer.byteLength(result.stdout, "utf8")).toBeLessThan(1_000_100);
      expect(result.stdout).toMatch(/\n\.\.\.\[output truncated by TRACE at 1000000 bytes\]$/);
      expect(result.stdout).not.toContain("\uFFFD");
      expect(result.stderr).toBe("short");
    });

    it("reports a timeout honestly — TRACE stopped waiting; it did not stop venya", async () => {
      const client = mockClient();
      client.execute.mockRejectedValue(new VenyaTimeoutError(30_000));

      const result = await run(client, "/usr/bin/sleep 600");

      expect(result).toMatchObject({ exitCode: null, timedOut: true });
      expect(result.stderr).toContain("venya may still be running it");
    });

    it("reports a cancellation the same way", async () => {
      const client = mockClient();
      client.execute.mockRejectedValue(new VenyaAbortedError());

      expect(await run(client, "/usr/bin/sleep 600")).toMatchObject({ exitCode: null, timedOut: false, cancelled: true });
    });

    it("lets an expired session surface as an error — it never fabricates a result", async () => {
      const client = mockClient();
      client.execute.mockRejectedValue(new VenyaSessionExpiredError());

      await expect(run(client, "/usr/bin/whoami")).rejects.toBeInstanceOf(VenyaSessionExpiredError);
    });

    it("fails before contacting venya when no session is connected", async () => {
      const client = mockClient();
      const { connector } = connectorWith(client);

      await expect(connector.executeCommand(target({ credential: undefined }), "/usr/bin/whoami", { timeoutMs: 1000 })).rejects.toBeInstanceOf(ConnectorError);
      expect(client.createSession).not.toHaveBeenCalled();
      expect(client.execute).not.toHaveBeenCalled();
    });

    it("sends nothing to an executor venya doesn't list as active — or doesn't know", async () => {
      const revoked = mockClient();
      revoked.listExecutors.mockResolvedValue([executor({ status: "revoked" })]);
      await expect(run(revoked, "/usr/bin/id")).rejects.toThrow(/revoked in venya/);
      expect(revoked.createSession).not.toHaveBeenCalled();

      const unknown = mockClient();
      unknown.listExecutors.mockResolvedValue([executor({ id: "someone-else" })]);
      await expect(run(unknown, "/usr/bin/id")).rejects.toThrow(/not registered/);
      expect(unknown.createSession).not.toHaveBeenCalled();
    });

    it("says plainly when a timeout or cancel came BEFORE the command was sent — nothing ran", async () => {
      const slowSession = mockClient();
      slowSession.createSession.mockRejectedValue(new VenyaTimeoutError(1_000));
      const timedOut = await run(slowSession, "/usr/bin/id");
      expect(timedOut).toMatchObject({ exitCode: null, timedOut: true });
      expect(timedOut.stderr).toMatch(/nothing ran/);
      expect(timedOut.stderr).not.toMatch(/may still be running/);
      expect(slowSession.execute).not.toHaveBeenCalled();

      const cancelled = mockClient();
      cancelled.createSession.mockRejectedValue(new VenyaAbortedError());
      expect((await run(cancelled, "/usr/bin/id")).stderr).toMatch(/nothing ran/);
    });

    it("warns that the command may have run when the connection fails, or the reply is refused, AFTER it was sent", async () => {
      const dropped = mockClient();
      dropped.execute.mockRejectedValue(new VenyaUnreachableError("connection closed before venya finished responding"));
      const result = await run(dropped, "/usr/sbin/reboot");
      expect(result).toMatchObject({ exitCode: null, timedOut: false });
      expect(result.stderr).toMatch(/may have run/);
      expect(result.stderr).toMatch(/before running it again/);

      const tooBig = mockClient();
      tooBig.execute.mockRejectedValue(new VenyaResponseTooLargeError(16));
      expect((await run(tooBig, "/usr/bin/cat /dev/zero")).stderr).toMatch(/may have run/);
    });

    it("but lets a connection failure BEFORE sending surface as a plain error — nothing was dispatched", async () => {
      const down = mockClient();
      down.createSession.mockRejectedValue(new VenyaUnreachableError("ECONNREFUSED"));

      await expect(run(down, "/usr/bin/id")).rejects.toBeInstanceOf(VenyaUnreachableError);
    });

    it("refuses an absurdly long command before doing any work on it", async () => {
      const client = mockClient();
      await expect(run(client, `/usr/bin/echo ${"x".repeat(20_000)}`)).rejects.toThrow(/at most 16384 characters/);
      expect(client.listExecutors).not.toHaveBeenCalled();
    });
  });
});

describe("parseVenyaCommand", () => {
  it("leaves an ordinary command alone", () => {
    expect(parseVenyaCommand("  /usr/bin/uname -a  ")).toEqual({ command: "/usr/bin/uname -a", secretKeys: [] });
  });

  it("reads leading --secret flags (both spellings, de-duplicated) and consumes the -- separator", () => {
    expect(parseVenyaCommand("--secret a --secret=b_2 --secret a -- /bin/cat /run/secrets/venya/3")).toEqual({
      command: "/bin/cat /run/secrets/venya/3",
      secretKeys: ["a", "b_2"],
    });
  });

  it("only treats LEADING flags as venya's — a later --secret belongs to the remote command", () => {
    expect(parseVenyaCommand("/usr/bin/tool --secret not-ours")).toEqual({ command: "/usr/bin/tool --secret not-ours", secretKeys: [] });
  });

  it("stops at the 17th secret instead of reading on", () => {
    const flags = Array.from({ length: 17 }, (_, i) => `--secret key-${i}`).join(" ");
    expect(() => parseVenyaCommand(`${flags} -- /usr/bin/id`)).toThrow(/at most 16 secrets/);
  });

  it("rejects a malformed or dangling --secret instead of guessing", () => {
    expect(() => parseVenyaCommand("--secret 'x;rm' -- /bin/true")).toThrow(ConnectorError);
    expect(() => parseVenyaCommand("--secret")).toThrow(ConnectorError);
    expect(() => parseVenyaCommand("--secret web3-ssh --")).toThrow(ConnectorError); // no command left
    expect(() => parseVenyaCommand("   ")).toThrow(ConnectorError);
  });
});
