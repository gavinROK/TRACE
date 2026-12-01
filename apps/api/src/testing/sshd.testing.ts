import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { appendFileSync } from "node:fs";
import { utils as sshUtils } from "ssh2";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { connect, createServer } from "node:net";
import { tmpdir, userInfo } from "node:os";
import { dirname, join } from "node:path";

/**
 * A REAL OpenSSH server, started unprivileged on loopback for one test
 * run: its own host key, its own authorized key, a throwaway directory.
 * It can only log in the user running the tests (an unprivileged sshd
 * cannot switch users) and accepts only the key generated here.
 *
 * This is the "disposable downstream target" for integration tests: the
 * commands TRACE sends really cross the SSH protocol and really run.
 */
export interface DisposableSshd {
  host: string;
  port: number;
  username: string;
  privateKey: string;
  publicKey: string;
  /** This server's public host key blob, base64 — the middle field of its .pub file. */
  hostKeyBase64: string;
  /** A scratch directory the remote commands can write to. */
  dir: string;
  log(): string;
  /** Generates a key the way this machine's ssh-keygen does (extra
   * arguments allowed), lets it log in here, and returns the private key. */
  keygen(name: string, args: string[]): string;
  stop(): Promise<void>;
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as { port: number };
      server.close(() => resolve(port));
    });
  });
}

async function waitForPort(port: number, child: ChildProcess, log: () => string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`sshd exited before it was ready:\n${log()}`);
    const open = await new Promise<boolean>((resolve) => {
      const socket = connect(port, "127.0.0.1");
      socket.once("connect", () => {
        socket.destroy();
        resolve(true);
      });
      socket.once("error", () => resolve(false));
    });
    if (open) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`sshd did not start listening on ${port}:\n${log()}`);
}

/**
 * `acceptKeyOf`: make this server accept the same user key as another
 * one — two hosts one credential can log in to. Without it, each server
 * accepts only its own key.
 */
export async function startDisposableSshd(sshdBin: string, options: { acceptKeyOf?: DisposableSshd } = {}): Promise<DisposableSshd> {
  const dir = mkdtempSync(join(tmpdir(), "trace-sshd-"));
  const keygen = join(dirname(sshdBin), "..", "bin", "ssh-keygen");
  const sshKeygen = (() => {
    try {
      execFileSync(keygen, ["-?"], { stdio: "ignore" });
      return keygen;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ENOENT" ? "ssh-keygen" : keygen;
    }
  })();
  execFileSync(sshKeygen, ["-q", "-t", "ed25519", "-N", "", "-f", join(dir, "host_key")]);
  // PEM, because that is the private-key format TRACE's SSH library reads everywhere.
  if (options.acceptKeyOf) {
    writeFileSync(join(dir, "user_key"), options.acceptKeyOf.privateKey, { mode: 0o600 });
    writeFileSync(join(dir, "user_key.pub"), options.acceptKeyOf.publicKey);
  } else {
    // Generated here rather than by ssh-keygen, so the harness does not
    // depend on which private-key format this machine's ssh-keygen
    // writes. (Keys as ssh-keygen writes them are a test of their own.)
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 3072, privateKeyEncoding: { type: "pkcs1", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } });
    const parsed = sshUtils.parseKey(privateKey);
    if (parsed instanceof Error) throw parsed;
    writeFileSync(join(dir, "user_key"), privateKey, { mode: 0o600 });
    writeFileSync(join(dir, "user_key.pub"), `ssh-rsa ${parsed.getPublicSSH().toString("base64")} trace-test\n`);
  }
  writeFileSync(join(dir, "authorized_keys"), readFileSync(join(dir, "user_key.pub")), { mode: 0o600 });

  const port = await freePort();
  const logPath = join(dir, "sshd.log");
  writeFileSync(
    join(dir, "sshd_config"),
    [
      `Port ${port}`,
      "ListenAddress 127.0.0.1",
      `HostKey ${join(dir, "host_key")}`,
      `PidFile ${join(dir, "sshd.pid")}`,
      `AuthorizedKeysFile ${join(dir, "authorized_keys")}`,
      "PasswordAuthentication no",
      "KbdInteractiveAuthentication no",
      "UsePAM no",
      "StrictModes no",
      "LogLevel VERBOSE",
      "MaxSessions 32",
      "MaxStartups 64:30:128",
      "",
    ].join("\n"),
  );
  const log = () => {
    try {
      return readFileSync(logPath, "utf8");
    } catch {
      return "";
    }
  };
  const child = spawn(sshdBin, ["-D", "-e", "-f", join(dir, "sshd_config"), "-E", logPath], { stdio: "ignore" });
  await waitForPort(port, child, log);

  const hostKeyBase64 = readFileSync(join(dir, "host_key.pub"), "utf8").trim().split(/\s+/)[1];
  return {
    host: "127.0.0.1",
    port,
    username: userInfo().username,
    privateKey: readFileSync(join(dir, "user_key"), "utf8"),
    publicKey: readFileSync(join(dir, "user_key.pub"), "utf8"),
    hostKeyBase64,
    dir,
    log,
    keygen: (name: string, args: string[]) => {
      execFileSync(sshKeygen, ["-q", "-N", "", "-f", join(dir, name), ...args]);
      appendFileSync(join(dir, "authorized_keys"), readFileSync(join(dir, `${name}.pub`)));
      return readFileSync(join(dir, name), "utf8");
    },
    stop: () =>
      new Promise((resolve) => {
        if (child.exitCode !== null) return resolve();
        child.once("exit", () => resolve());
        child.kill("SIGTERM");
      }),
  };
}

/** True while a process with this pid exists. */
export function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export async function waitUntil(condition: () => boolean | Promise<boolean>, timeoutMs = 5_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await condition()) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return condition();
}
