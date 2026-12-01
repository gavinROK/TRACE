import { readFileSync } from "node:fs";
import { join } from "node:path";
import { processExists, startDisposableSshd, waitUntil, type DisposableSshd } from "../../../testing/sshd.testing";
import { ConnectorError } from "../connector.types";
import { SshConnector } from "./ssh-connector";

/**
 * INTEGRATION — TRACE's SSH connector against a REAL OpenSSH server.
 *
 * Skipped unless TRACE_SSHD_BIN names an sshd binary (for example
 * /usr/sbin/sshd). The server is started unprivileged on loopback with
 * a throwaway host key and a throwaway user key; commands really cross
 * the SSH protocol and really run as the user running the tests.
 *
 * What this proves that the mocked spec next to it cannot: the wiring
 * against real ssh2 + real sshd — exit codes, both streams, the output
 * bound under real back-pressure, that a timeout or a cancel really
 * ends the remote process, and that a changed host key stops the
 * connection before any authentication is attempted.
 *
 * What it does not prove: anything about a particular device in the
 * lab, password authentication (an unprivileged sshd cannot check
 * passwords), or network failure between hosts — it is loopback.
 */
const SSHD_BIN = process.env.TRACE_SSHD_BIN;
const describeSshd = SSHD_BIN ? describe : describe.skip;

describeSshd("SshConnector against a real OpenSSH server (loopback, unprivileged)", () => {
  jest.setTimeout(60_000);
  let sshd: DisposableSshd;
  let other: DisposableSshd;

  const targetFor = (server: DisposableSshd, extra: Record<string, unknown> = {}) => ({
    deviceId: "dev-1",
    host: server.host,
    // The identity on record for the host, as a route would carry it once a person accepted it.
    credential: { protocol: "SSH" as const, payload: { username: server.username, privateKey: server.privateKey, port: server.port, hostKeyFingerprint: server.hostKeyBase64, ...extra } },
  });
  const accepted = (server: DisposableSshd) => (server.log().match(/Accepted publickey/g) ?? []).length;

  beforeAll(async () => {
    sshd = await startDisposableSshd(SSHD_BIN as string);
    other = await startDisposableSshd(SSHD_BIN as string);
  });

  afterAll(async () => {
    await sshd?.stop();
    await other?.stop();
  });

  it("runs a real command and reports stdout, stderr and the exit code", async () => {
    const result = await new SshConnector().executeCommand(targetFor(sshd), "echo out; echo err >&2; exit 7", { timeoutMs: 10_000 });

    expect(result).toMatchObject({ exitCode: 7, stdout: "out\n", stderr: "err\n", timedOut: false });
  });

  it("stops accumulating at the output limit while the remote command keeps printing, and still gets the exit code", async () => {
    const before = process.memoryUsage().rss;
    const result = await new SshConnector().executeCommand(targetFor(sshd), "head -c 60000000 /dev/zero | tr '\\0' 'A'; echo tail-marker >&2", { timeoutMs: 30_000 });

    expect(result.exitCode).toBe(0);
    expect(Buffer.byteLength(result.stdout)).toBeLessThan(1_000_100);
    expect(result.stdout).toContain("truncated by TRACE at 1000000 bytes");
    expect(result.stderr).toBe("tail-marker\n"); // the other stream is bounded separately, and intact
    expect(process.memoryUsage().rss - before).toBeLessThan(40_000_000); // 60 MB was printed; it was not kept
  });

  it("a timeout ends the remote process — it is not left running on the device — and returns what had been printed", async () => {
    const pidFile = join(sshd.dir, "timeout.pid");
    const result = await new SshConnector().executeCommand(targetFor(sshd), `echo $$ > ${pidFile}; echo started; exec sleep 300`, { timeoutMs: 1_500 });

    expect(result).toMatchObject({ timedOut: true, exitCode: null, stdout: "started\n" });
    const pid = Number(readFileSync(pidFile, "utf8").trim());
    expect(pid).toBeGreaterThan(1);
    expect(await waitUntil(() => !processExists(pid), 5_000)).toBe(true);
  });

  it("a cancel ends the remote process too", async () => {
    const pidFile = join(sshd.dir, "cancel.pid");
    const controller = new AbortController();
    const pending = new SshConnector().executeCommand(targetFor(sshd), `echo $$ > ${pidFile}; echo started; exec sleep 300`, { timeoutMs: 60_000, signal: controller.signal });
    expect(
      await waitUntil(() => {
        try {
          return readFileSync(pidFile, "utf8").trim().length > 0;
        } catch {
          return false;
        }
      }),
    ).toBe(true);
    const pid = Number(readFileSync(pidFile, "utf8").trim());
    expect(processExists(pid)).toBe(true);

    controller.abort();
    const result = await pending;

    expect(result).toMatchObject({ cancelled: true, exitCode: null });
    expect(await waitUntil(() => !processExists(pid), 5_000)).toBe(true);
  });

  it("with no identity on record it does not connect at all: the server sees no connection, let alone a sign-in", async () => {
    const before = sshd.log().length;
    const logins = accepted(sshd);

    await expect(new SshConnector().executeCommand(targetFor(sshd, { hostKeyFingerprint: undefined }), "echo should-never-run", { timeoutMs: 10_000 })).rejects.toThrow(
      /No host identity is on record/,
    );
    const health = await new SshConnector().getHealth(targetFor(sshd, { hostKeyFingerprint: undefined }));

    expect(health).toMatchObject({ onlineState: "OFFLINE", detail: expect.stringMatching(/No host identity is on record/) });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(sshd.log().length).toBe(before);
    expect(accepted(sshd)).toBe(logins);
  });

  it("connects when the pinned key matches", async () => {
    const result = await new SshConnector().executeCommand(targetFor(sshd, { hostKeyFingerprint: sshd.hostKeyBase64 }), "echo pinned-ok", { timeoutMs: 10_000 });
    expect(result).toMatchObject({ exitCode: 0, stdout: "pinned-ok\n" });
  });

  it("refuses a server whose host key is not the pinned one — before authenticating, so nothing is offered to the wrong machine", async () => {
    const before = accepted(other);
    // The credential was pinned to the first server; the address now leads to a different one.
    const retargeted = { ...targetFor(other, { hostKeyFingerprint: sshd.hostKeyBase64 }) };

    await expect(new SshConnector().executeCommand(retargeted, "echo should-never-run > " + join(other.dir, "ran"), { timeoutMs: 10_000 })).rejects.toThrow(
      /does not match the pinned fingerprint/,
    );

    expect(accepted(other)).toBe(before); // no login happened on the impostor
    expect(() => readFileSync(join(other.dir, "ran"))).toThrow(); // and the command did not run
  });

  it.each([
    ["ed25519, as ssh-keygen writes it by default", ["-t", "ed25519"]],
    ["ecdsa, as ssh-keygen writes it by default", ["-t", "ecdsa", "-b", "256"]],
    ["rsa, as ssh-keygen writes it by default", ["-t", "rsa", "-b", "3072"]],
  ])("logs in with a private key generated by THIS machine's ssh-keygen: %s", async (name, args) => {
    const privateKey = sshd.keygen(`key-${name.split(",")[0]}`, args);
    const withKey = { deviceId: "dev-1", host: sshd.host, credential: { protocol: "SSH" as const, payload: { username: sshd.username, privateKey, port: sshd.port, hostKeyFingerprint: sshd.hostKeyBase64 } } };

    const result = await new SshConnector().executeCommand(withKey, "echo key-accepted", { timeoutMs: 10_000 });

    expect(result).toMatchObject({ exitCode: 0, stdout: "key-accepted\n" });
  });

  it("fails cleanly with the wrong key, and nothing runs", async () => {
    const wrong = { ...targetFor(sshd), credential: { protocol: "SSH" as const, payload: { username: sshd.username, privateKey: other.privateKey, port: sshd.port, hostKeyFingerprint: sshd.hostKeyBase64 } } };
    await expect(new SshConnector().executeCommand(wrong, "echo nope", { timeoutMs: 10_000 })).rejects.toThrow(/SSH connection failed/);
  });

  it("reads the identity a host presents without presenting anything to it: no sign-in is attempted, nothing is remembered", async () => {
    const connector = new SshConnector();
    const before = sshd.log().length;

    const identity = await connector.probeIdentity(sshd.host, sshd.port);

    expect(identity).toEqual({ kind: "ssh-host-key", fingerprint: sshd.hostKeyBase64 });
    await waitUntil(() => sshd.log().length > before, 2_000);
    const since = sshd.log().slice(before);
    // The server never saw an authentication request — not even for the placeholder name.
    expect(since).not.toContain("trace-identity-probe");
    expect(since).not.toMatch(/Accepted|Failed (none|password|publickey)|userauth/i);
    // Looking is not trusting: a different host at the same address is still judged against what is on record, not against this.
    expect((await connector.probeIdentity(other.host, other.port)).fingerprint).toBe(other.hostKeyBase64);
    const pinnedToOther = targetFor(sshd, { hostKeyFingerprint: other.hostKeyBase64 });
    await expect(connector.executeCommand(pinnedToOther, "echo nope", { timeoutMs: 10_000 })).rejects.toThrow(/host key/i);
  });

  it("says so, within its time limit, when there is no identity to read", async () => {
    const started = Date.now();
    await expect(new SshConnector().probeIdentity("127.0.0.1", 1, 3_000)).rejects.toThrow(/Could not read a host key from 127\.0\.0\.1:1/);
    expect(Date.now() - started).toBeLessThan(4_000);
  });

  it("fails cleanly, within its time limit, when nothing is listening", async () => {
    const started = Date.now();
    const dead = { deviceId: "dev-1", host: "127.0.0.1", credential: { protocol: "SSH" as const, payload: { username: sshd.username, privateKey: sshd.privateKey, port: 1, hostKeyFingerprint: sshd.hostKeyBase64 } } };
    await expect(new SshConnector().executeCommand(dead, "true", { timeoutMs: 5_000 })).rejects.toThrow(ConnectorError);
    expect(Date.now() - started).toBeLessThan(6_000);
  });
});
