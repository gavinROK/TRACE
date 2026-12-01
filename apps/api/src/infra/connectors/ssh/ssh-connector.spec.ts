import { EventEmitter } from "node:events";
import { ConnectorError } from "../connector.types";
import { SshConnector } from "./ssh-connector";

/**
 * ssh2's Client is mocked here rather than exercised against a real
 * sshd — this verifies the connector's own logic (credential validation,
 * timeout handling, stdout/stderr/exit-code wiring, host-key
 * trust-on-first-use) without requiring live infrastructure. Running
 * this connector against a real Linux host (e.g. a homelab server) is a
 * separate, manual verification step documented in README.md.
 */
class FakeStream extends EventEmitter {
  stderr = new EventEmitter();
}

/** The fingerprint every FakeClient "presents" during its simulated
 * handshake — deterministic so tests can assert on the exact base64
 * string `verifyHostKey` will see, matching what a real ssh2 handshake
 * would hand the connector's `hostVerifier`. */
const FAKE_HOST_KEY_HASH = Buffer.from("fake-key-hash-for-tests");
const FAKE_HOST_KEY_FINGERPRINT = FAKE_HOST_KEY_HASH.toString("base64");

class FakeClient extends EventEmitter {
  lastExecCommand: string | undefined;
  nextExitCode = 0;
  nextStdout = "";
  nextStderr = "";
  connect(config: { hostVerifier?: (keyHash: Buffer) => boolean }) {
    const accepted = config.hostVerifier ? config.hostVerifier(FAKE_HOST_KEY_HASH) : true;
    if (!accepted) {
      queueMicrotask(() => this.emit("error", new Error("host key verification failed")));
      return this;
    }
    queueMicrotask(() => this.emit("ready"));
    return this;
  }
  exec(command: string, callback: (err: Error | undefined, stream: FakeStream) => void) {
    this.lastExecCommand = command;
    const stream = new FakeStream();
    callback(undefined, stream);
    queueMicrotask(() => {
      stream.emit("data", Buffer.from(this.nextStdout));
      stream.stderr.emit("data", Buffer.from(this.nextStderr));
      stream.emit("close", this.nextExitCode);
    });
  }
  end() {}
}

let fakeClient: FakeClient;

jest.mock("ssh2", () => ({
  Client: jest.fn().mockImplementation(() => fakeClient),
}));

describe("SshConnector", () => {
  const connector = new SshConnector();

  beforeEach(() => {
    fakeClient = new FakeClient();
  });

  const target = {
    deviceId: "dev-1",
    host: "10.0.0.5",
    credential: {
      protocol: "SSH" as const,
      // Every target carries the identity on record for its host: the
      // connector does not connect with a credential without one.
      payload: { username: "gavin", password: "secret", hostKeyFingerprint: FAKE_HOST_KEY_FINGERPRINT },
    },
  };
  const unidentified = { ...target, credential: { ...target.credential, payload: { username: "gavin", password: "secret" } } };

  it("rejects when no credential is attached", async () => {
    await expect(
      connector.executeCommand({ deviceId: "dev-1", host: "10.0.0.5" }, "uptime", { timeoutMs: 1000 }),
    ).rejects.toThrow(ConnectorError);
  });

  it("executes a command and returns stdout/stderr/exit code", async () => {
    fakeClient.nextStdout = "hello\n";
    fakeClient.nextExitCode = 0;

    const result = await connector.executeCommand(target, "echo hello", { timeoutMs: 2000 });

    expect(result).toMatchObject({ exitCode: 0, stdout: "hello\n", stderr: "", timedOut: false });
    expect(fakeClient.lastExecCommand).toBe("echo hello");
  });

  it("does not connect at all when no host identity is on record — a credential is never presented to a host nobody accepted", async () => {
    await expect(connector.executeCommand(unidentified, "true", { timeoutMs: 2000 })).rejects.toThrow(/No host identity is on record for 10\.0\.0\.5:22/);
    expect(fakeClient.lastExecCommand).toBeUndefined();
  });

  it("reports OFFLINE health when the probe exits non-zero", async () => {
    fakeClient.nextExitCode = 1;

    const health = await connector.getHealth(target);

    expect(health.onlineState).toBe("OFFLINE");
  });

  it("reports ONLINE health when the probe succeeds", async () => {
    fakeClient.nextExitCode = 0;

    const health = await connector.getHealth(target);

    expect(health.onlineState).toBe("ONLINE");
  });

  it("parses the metrics probe output into typed readings", async () => {
    // load1=0.25 memUsed=4000000000 memTotal=8000000000 uptime=12345.6 diskUsed=10000000000 diskTotal=100000000000
    fakeClient.nextStdout = "0.25 4000000000 8000000000 12345.6 10000000000 100000000000";
    fakeClient.nextExitCode = 0;

    const readings = await connector.getMetrics(target);

    const cpu = readings.find((r) => r.kind === "CPU_UTILIZATION");
    const mem = readings.find((r) => r.kind === "MEMORY_UTILIZATION");
    const uptime = readings.find((r) => r.kind === "UPTIME_SECONDS");
    const disk = readings.find((r) => r.kind === "DISK_UTILIZATION");

    expect(cpu?.value).toBe(0.25);
    expect(mem?.value).toBe(50);
    expect(uptime?.value).toBe(12345.6);
    expect(disk?.value).toBe(10);
  });

  it("cancels a running command when its AbortSignal fires", async () => {
    fakeClient.exec = (_command: string, callback: (err: Error | undefined, stream: FakeStream) => void) => {
      callback(undefined, new FakeStream()); // never emits "close" on its own
    };
    const controller = new AbortController();

    const resultPromise = connector.executeCommand(target, "sleep 999", { timeoutMs: 5000, signal: controller.signal });
    controller.abort();
    const result = await resultPromise;

    expect(result.cancelled).toBe(true);
    expect(result.exitCode).toBeNull();
  });

  it("does not even connect when the command was cancelled before it started", async () => {
    const connect = jest.spyOn(fakeClient, "connect");
    const controller = new AbortController();
    controller.abort();

    const result = await connector.executeCommand(target, "sleep 999", { timeoutMs: 5000, signal: controller.signal });

    expect(result).toMatchObject({ cancelled: true, exitCode: null });
    expect(connect).not.toHaveBeenCalled();
  });

  it("on cancel, asks the server to end the process (not just hangs up) and returns what had been printed so far", async () => {
    const signals: string[] = [];
    let closed = false;
    let stream!: FakeStream & { signal: (name: string) => void; close: () => void };
    fakeClient.exec = (_command: string, callback: (err: Error | undefined, stream: FakeStream) => void) => {
      stream = Object.assign(new FakeStream(), { signal: (name: string) => void signals.push(name), close: () => void (closed = true) });
      callback(undefined, stream);
      queueMicrotask(() => {
        stream.emit("data", Buffer.from("step 1 done\n"));
        stream.stderr.emit("data", Buffer.from("warning: slow\n"));
      });
    };
    const controller = new AbortController();

    const resultPromise = connector.executeCommand(target, "long-job", { timeoutMs: 5000, signal: controller.signal });
    await new Promise((resolve) => setImmediate(resolve));
    controller.abort();
    const result = await resultPromise;

    expect(signals).toEqual(["KILL"]);
    expect(closed).toBe(true);
    expect(result).toMatchObject({ cancelled: true, stdout: "step 1 done\n" });
    expect(result.stderr).toBe("warning: slow\n\ncommand cancelled");
  });

  it("on timeout, also ends the remote process and keeps the partial output", async () => {
    const signals: string[] = [];
    fakeClient.exec = (_command: string, callback: (err: Error | undefined, stream: FakeStream) => void) => {
      const stream = Object.assign(new FakeStream(), { signal: (name: string) => void signals.push(name), close: () => undefined });
      callback(undefined, stream);
      queueMicrotask(() => stream.emit("data", Buffer.from("partial")));
    };

    const result = await connector.executeCommand(target, "sleep 999", { timeoutMs: 20 });

    expect(result).toMatchObject({ timedOut: true, stdout: "partial", stderr: "command timed out" });
    expect(signals).toEqual(["KILL"]);
  });

  it("stops accumulating output at the limit however much the command prints", async () => {
    fakeClient.exec = (_command: string, callback: (err: Error | undefined, stream: FakeStream) => void) => {
      const stream = new FakeStream();
      callback(undefined, stream);
      queueMicrotask(() => {
        for (let i = 0; i < 64; i += 1) stream.emit("data", Buffer.alloc(65_536, 0x41)); // 4 MiB
        stream.emit("close", 0);
      });
    };

    const result = await connector.executeCommand(target, "yes", { timeoutMs: 5000 });

    expect(Buffer.byteLength(result.stdout)).toBeLessThan(1_000_100);
    expect(result.stdout).toContain("truncated by TRACE at 1000000 bytes");
    expect(result.exitCode).toBe(0);
  });

  it("times out a command that never closes its stream", async () => {
    fakeClient.exec = (_command: string, callback: (err: Error | undefined, stream: FakeStream) => void) => {
      callback(undefined, new FakeStream()); // never emits "close"
    };

    const result = await connector.executeCommand(target, "sleep 999", { timeoutMs: 20 });

    expect(result.timedOut).toBe(true);
    expect(result.exitCode).toBeNull();
  });

  describe("host key pinning", () => {
    it("reports a host with no identity on record as OFFLINE, with the reason — it accepts nothing on its own", async () => {
      const health = await new SshConnector().getHealth(unidentified);

      expect(health.onlineState).toBe("OFFLINE");
      expect(health.detail).toMatch(/No host identity is on record/);
      expect(fakeClient.lastExecCommand).toBeUndefined();
    });

    it("connects when the host presents the identity on record", async () => {
      const health = await new SshConnector().getHealth({ ...target, host: "10.0.0.50" });

      expect(health.onlineState).toBe("ONLINE");
      expect(health).not.toHaveProperty("newlyPinnedHostKeyFingerprint");
    });

    it("refuses to connect — never silently accepting a changed host key — when the pinned fingerprint doesn't match", async () => {
      const mismatchedTarget = {
        ...target,
        host: "10.0.0.51",
        credential: { ...target.credential, payload: { ...target.credential.payload, hostKeyFingerprint: "a-completely-different-fingerprint" } },
      };
      const freshConnector = new SshConnector();

      const health = await freshConnector.getHealth(mismatchedTarget);

      expect(health.onlineState).toBe("OFFLINE");
      expect(health.detail).toMatch(/host key/i);
      expect(fakeClient.lastExecCommand).toBeUndefined();
    });
  });

  describe("runDiagnostic", () => {
    it("runs os_info and returns capped, uninterpreted output", async () => {
      fakeClient.nextStdout = "NAME=Ubuntu\nVERSION=22.04";
      fakeClient.nextExitCode = 0;

      const result = await connector.runDiagnostic!(target, "os_info");

      expect(result.name).toBe("os_info");
      expect(result.output).toContain("Ubuntu");
      expect(fakeClient.lastExecCommand).toContain("/etc/os-release");
    });

    it("rejects a service_status call with a shell-metacharacter service name before it ever reaches a command", async () => {
      await expect(connector.runDiagnostic!(target, "service_status", { service: "nginx; rm -rf /" })).rejects.toThrow(/plain identifier/);
    });

    it("accepts a valid service name and interpolates only that", async () => {
      fakeClient.nextStdout = "active";
      fakeClient.nextExitCode = 0;

      await connector.runDiagnostic!(target, "service_status", { service: "nginx" });

      expect(fakeClient.lastExecCommand).toContain("systemctl status nginx");
    });

    it("clamps system_logs line count into [1, 1000]", async () => {
      fakeClient.nextExitCode = 0;

      await connector.runDiagnostic!(target, "system_logs", { lines: 999999 });

      expect(fakeClient.lastExecCommand).toContain("-n 1000");
    });

    it("parses security_posture into structured findings, not a raw dump", async () => {
      fakeClient.nextStdout = [
        "---SSHD---",
        "PermitRootLogin yes",
        "PasswordAuthentication yes",
        "---SUDO---",
        "sudo:x:27:gavin",
        "---FAILEDLOGINS---",
        "42",
        "---UPDATES---",
        "3",
        "---IDENTITY---",
        "uid=1000(gavin) gid=1000(gavin)",
        "---WORLDWRITABLE---",
        "/etc/foo.conf",
      ].join("\n");
      fakeClient.nextExitCode = 0;

      const result = await connector.runDiagnostic!(target, "security_posture");

      expect(result.findings).toBeDefined();
      const bySeverityHigh = result.findings!.filter((f) => f.severity === "high");
      expect(bySeverityHigh.some((f) => f.check === "sshd:PermitRootLogin")).toBe(true);
      expect(bySeverityHigh.some((f) => f.check === "filesystem:world-writable")).toBe(true);
      expect(result.findings!.find((f) => f.check === "auth:failed-logins")?.detail).toContain("42");
      expect(result.findings!.find((f) => f.check === "packages:upgradable")?.detail).toContain("3 package");
    });
  });

  describe("performAction", () => {
    it("rejects an unsupported action without touching the SSH connection", async () => {
      const result = await connector.performAction!(target, "delete_everything");

      expect(result.success).toBe(false);
      expect(fakeClient.lastExecCommand).toBeUndefined();
    });

    it("rejects an unsafe service name for service_restart", async () => {
      await expect(connector.performAction!(target, "service_restart", { service: "$(reboot)" })).rejects.toThrow(/plain identifier/);
    });

    it("runs service_restart with a validated service name and reports success from the exit code", async () => {
      fakeClient.nextExitCode = 0;
      fakeClient.nextStdout = "active";

      const result = await connector.performAction!(target, "service_restart", { service: "nginx" });

      expect(result.success).toBe(true);
      expect(fakeClient.lastExecCommand).toContain("systemctl restart nginx");
    });

    it("reports failure (not a thrown error) when the remote command exits non-zero", async () => {
      fakeClient.nextExitCode = 1;
      fakeClient.nextStderr = "Unit nope.service not found.";

      const result = await connector.performAction!(target, "service_restart", { service: "nope" });

      expect(result.success).toBe(false);
      expect(result.detail).toContain("not found");
    });
  });
});
