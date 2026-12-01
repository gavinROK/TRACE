import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { promisify } from "node:util";
import { Injectable, Logger } from "@nestjs/common";

const execFileAsync = promisify(execFile);
const KEYCHAIN_SERVICE = "TRACE";
const KEYCHAIN_ACCOUNT = "trace-master-key";

/**
 * Loads (or creates, on first run) the single symmetric key that
 * encrypts every InfraCredential row. Per PRODUCT_SPEC.md section 12
 * ("Prefer macOS Keychain integration"), the key itself lives in the
 * macOS login Keychain via the `security` CLI — never in the Postgres
 * database, and never written to a file this repo could accidentally
 * commit. `security` is invoked with execFile and a fixed argument
 * array (never a shell string), so nothing here is vulnerable to
 * argument/shell injection.
 *
 * On a server or in a container there is no Keychain. There the key
 * comes from a FILE named by TRACE_MASTER_KEY_FILE — a Docker/systemd
 * secret, readable only by the service account, kept outside the
 * database and outside the image, and backed up separately from the
 * database (a database dump without it is deliberately useless for
 * recovering credentials). The file holds the base64 of 32 random
 * bytes. It must be a regular file that nobody else can write and that
 * "other" cannot read; anything looser is refused rather than used.
 *
 * TRACE_MASTER_KEY (base64, 32 bytes) is accepted as an explicit
 * override for CI and non-macOS deployments, where there is no
 * Keychain to use — this is documented in README.md as less secure
 * than Keychain storage and intended for test/CI, not a real homelab
 * deployment.
 */
@Injectable()
export class MasterKeyStore {
  private readonly logger = new Logger(MasterKeyStore.name);
  private cachedKey: Buffer | undefined;

  async getKey(): Promise<Buffer> {
    if (this.cachedKey) return this.cachedKey;

    const keyFile = process.env.TRACE_MASTER_KEY_FILE;
    if (keyFile) {
      this.cachedKey = readKeyFile(keyFile);
      this.assertKeyLength(this.cachedKey);
      this.logger.log("Loaded the TRACE master key from TRACE_MASTER_KEY_FILE.");
      return this.cachedKey;
    }

    const override = process.env.TRACE_MASTER_KEY;
    if (override) {
      this.logger.warn("Using TRACE_MASTER_KEY env override instead of macOS Keychain — intended for CI/test only.");
      this.cachedKey = Buffer.from(override, "base64");
      this.assertKeyLength(this.cachedKey);
      return this.cachedKey;
    }

    if (process.platform !== "darwin") {
      throw new Error(
        "No macOS Keychain available on this platform and no master key was provided. " +
          "Set TRACE_MASTER_KEY_FILE to a file holding a base64-encoded 32-byte key (see deploy/README.md).",
      );
    }

    const existing = await this.readFromKeychain();
    if (existing) {
      this.cachedKey = existing;
      return existing;
    }

    const generated = randomBytes(32);
    await this.writeToKeychain(generated);
    this.logger.log("Generated a new TRACE master key and stored it in the macOS Keychain.");
    this.cachedKey = generated;
    return generated;
  }

  private assertKeyLength(key: Buffer): void {
    if (key.length !== 32) {
      throw new Error(`The TRACE master key must decode to exactly 32 bytes, got ${key.length}`);
    }
  }

  private async readFromKeychain(): Promise<Buffer | undefined> {
    try {
      const { stdout } = await execFileAsync("security", [
        "find-generic-password",
        "-a",
        KEYCHAIN_ACCOUNT,
        "-s",
        KEYCHAIN_SERVICE,
        "-w",
      ]);
      const key = Buffer.from(stdout.trim(), "base64");
      this.assertKeyLength(key);
      return key;
    } catch {
      return undefined;
    }
  }

  private async writeToKeychain(key: Buffer): Promise<void> {
    await execFileAsync("security", [
      "add-generic-password",
      "-a",
      KEYCHAIN_ACCOUNT,
      "-s",
      KEYCHAIN_SERVICE,
      "-w",
      key.toString("base64"),
      "-U",
    ]);
  }
}

/** Reads the key from a secret file, refusing one whose permissions
 * would let another account read or replace it. Never includes the
 * file's contents in an error. */
function readKeyFile(path: string): Buffer {
  let stat;
  try {
    stat = lstatSync(path);
  } catch {
    throw new Error("TRACE_MASTER_KEY_FILE names a file that does not exist or cannot be examined");
  }
  if (!stat.isFile()) throw new Error("TRACE_MASTER_KEY_FILE must name a regular file (not a link or a directory)");
  if ((stat.mode & 0o022) !== 0) throw new Error("TRACE_MASTER_KEY_FILE is writable by group or others — refusing to use a key anyone else could replace (chmod 600)");
  if ((stat.mode & 0o004) !== 0) throw new Error("TRACE_MASTER_KEY_FILE is readable by everyone — refusing to use it (chmod 600)");
  if (stat.size === 0 || stat.size > 4096) throw new Error("TRACE_MASTER_KEY_FILE does not look like a key file (empty, or far too large)");
  let text: string;
  try {
    text = readFileSync(path, "utf8").trim();
  } catch {
    throw new Error("TRACE_MASTER_KEY_FILE exists but this account cannot read it");
  }
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(text)) throw new Error("TRACE_MASTER_KEY_FILE must contain base64 text and nothing else");
  return Buffer.from(text, "base64");
}
