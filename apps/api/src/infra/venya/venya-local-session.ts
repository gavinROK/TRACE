import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { Injectable } from "@nestjs/common";
import { VenyaConfigError } from "../connectors/venya/venya-client";
import type { VenyaConnection } from "../connectors/venya/venya-session.registry";

/** Why the local venya CLI session could not be adopted — always safe
 * to show the operator (it never contains token material). */
export class VenyaLocalSessionError extends VenyaConfigError {
  constructor(message: string) {
    super(message);
    this.name = "VenyaLocalSessionError";
  }
}

export interface VenyaLocalEnvironment {
  env: Record<string, string | undefined>;
  platform: string;
  homedir: string;
  fileExists(path: string): boolean;
  readFile(path: string): string;
  /** A regular file of certificate-like size — not a pipe, a device, or
   * a directory, any of which would stall or bloat the process that
   * later reads it. Falls back to `fileExists` when not provided. */
  isCertificateFile?(path: string): boolean;
}

export interface VenyaLocalSession extends VenyaConnection {
  /** Which config file the session was read from (a path, never its contents). */
  configPath: string;
}

/**
 * Reads the session the venya CLI wrote after `venya login` — a FIDO2
 * ceremony on this machine — so the operator never has to copy a bearer
 * token out of a file and paste it through a browser. The token goes
 * from venya's own config file straight into TRACE's encrypted
 * credential store, entirely server-side.
 *
 * Mirrors the venya CLI's own lookup (packages/cli api_client.py): the
 * VENYA_CONFIG override, then the platform config directory, then the
 * ~/.config location venya-mcp uses. The file holds exactly
 * `server_url` and `access_token`.
 *
 * Adopting a session means TRACE now refreshes it, and venya rotates the
 * token on refresh — so the copy left in the CLI's file goes stale. The
 * operator's next `venya` CLI command will simply ask for their key
 * again (a new, separate venya session); TRACE never writes to venya's
 * files.
 */
@Injectable()
export class VenyaLocalSessionReader {
  /** Overridden in tests; the real process environment otherwise. */
  protected environment(): VenyaLocalEnvironment {
    return {
      env: process.env,
      platform: process.platform,
      homedir: homedir(),
      fileExists: (path) => existsSync(path),
      readFile: (path) => readFileSync(path, "utf8"),
      isCertificateFile: (path) => {
        try {
          const info = statSync(path);
          return info.isFile() && info.size > 0 && info.size <= 1024 * 1024;
        } catch {
          return false;
        }
      },
    };
  }

  read(overrides: { caCertPath?: string } = {}): VenyaLocalSession {
    const environment = this.environment();
    const configPath = this.configCandidates(environment).find((candidate) => environment.fileExists(candidate));
    if (!configPath) {
      throw new VenyaLocalSessionError(
        "No venya CLI session was found on the machine TRACE runs on. Run `venya login` there (and touch your security key), then try again — or connect by providing the server URL and token instead.",
      );
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(environment.readFile(configPath));
    } catch {
      throw new VenyaLocalSessionError(`The venya CLI config at ${configPath} could not be read as JSON.`);
    }
    const config = (typeof parsed === "object" && parsed !== null ? parsed : {}) as Record<string, unknown>;
    const serverUrl = typeof config.server_url === "string" ? config.server_url.trim() : "";
    const accessToken = typeof config.access_token === "string" ? config.access_token.trim() : "";

    if (!serverUrl) {
      throw new VenyaLocalSessionError(`The venya CLI config at ${configPath} has no server_url — run \`venya login\` first.`);
    }
    if (!accessToken) {
      throw new VenyaLocalSessionError(`The venya CLI config at ${configPath} has no active session — run \`venya login\` and touch your security key.`);
    }

    const caCertPath = this.resolveCaCert(overrides.caCertPath);
    return { serverUrl, accessToken, ...(caCertPath ? { caCertPath } : {}), configPath };
  }

  /** Which CA file a venya core is verified against. An explicit path
   * from the operator wins, and must really be there — a typo fails
   * here, with a message that says so, rather than as an opaque TLS
   * error later. Otherwise the same places venya's own tools look.
   * `undefined` means "the system's trusted authorities"; there is no
   * outcome that turns certificate verification off. */
  resolveCaCert(explicit?: string): string | undefined {
    const environment = this.environment();
    const wanted = explicit?.trim();
    if (!wanted) return this.discoverCaCert(environment);

    const path = wanted === "~" || wanted.startsWith("~/") ? join(environment.homedir, wanted.slice(1)) : wanted;
    if (path.includes("\0") || !isAbsolute(path)) {
      throw new VenyaLocalSessionError("The CA certificate path must be an absolute path (or start with ~/) on the machine TRACE runs on.");
    }
    const usable = environment.isCertificateFile ? environment.isCertificateFile(path) : environment.fileExists(path);
    if (!usable) {
      throw new VenyaLocalSessionError(`No CA certificate file was found at ${path} on the machine TRACE runs on.`);
    }
    return path;
  }

  private configCandidates(environment: VenyaLocalEnvironment): string[] {
    const candidates: string[] = [];
    if (environment.env.VENYA_CONFIG) candidates.push(environment.env.VENYA_CONFIG);

    if (environment.platform === "darwin") {
      candidates.push(join(environment.homedir, "Library", "Application Support", "venya", "config.json"));
    } else if (environment.platform === "win32" && environment.env.APPDATA) {
      candidates.push(join(environment.env.APPDATA, "venya", "config.json"));
    }
    candidates.push(join(environment.homedir, ".config", "venya", "config.json"));
    return [...new Set(candidates)];
  }

  /** A venya core normally serves a certificate from its own private
   * CA. VENYA_CA_CERT is the variable venya-mcp itself uses; the
   * ~/.config/venya-ca.crt path is the one venya's docs install to.
   * Nothing found means "trust the system's CAs", never "skip
   * verification". */
  private discoverCaCert(environment: VenyaLocalEnvironment): string | undefined {
    const usable = (path: string): boolean => (environment.isCertificateFile ? environment.isCertificateFile(path) : environment.fileExists(path));
    const fromEnv = environment.env.VENYA_CA_CERT;
    if (fromEnv && usable(fromEnv)) return fromEnv;
    const documented = join(environment.homedir, ".config", "venya-ca.crt");
    return usable(documented) ? documented : undefined;
  }
}
