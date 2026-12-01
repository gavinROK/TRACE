import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

/**
 * Where a connection to one TRACE installation is kept on this
 * computer, and how it is read.
 *
 *   <dir>/connection.json   the address, and which certificate authority to trust (not secret)
 *   <dir>/token             the access token, readable by this user only
 *   <dir>/ca.crt            the installation's certificate authority, if it has its own (public)
 *   <dir>/trace-mcp.cjs     this bridge, as served by that installation
 *
 * The token is in a file of its own so that nothing else — an MCP
 * client's configuration, a backup of it, a process listing — ever
 * holds it.
 */
export interface StoredConnection {
  apiUrl: string;
  /** File name inside the directory, or null when the server's certificate is publicly trusted. */
  caFile: string | null;
  clientId?: string;
  name?: string;
  connectedAt?: string;
}

export interface Connection {
  apiUrl: string;
  token: string;
  /** Absolute path of a certificate authority to trust in addition to the public ones. */
  caFile?: string;
  /** Where it came from, for messages. */
  source: string;
}

export class ConfigurationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigurationError";
  }
}

const HOW_TO_CONNECT = "Connect from TRACE: Settings → Integrations → Connect a client.";

export function trimSlashes(url: string): string {
  return url.replace(/\/+$/, "");
}

/**
 * `~/.trace/mcp/<host>/<connection>` — one directory per connection, under the
 * installation it belongs to.
 *
 * Per connection, not per installation: two clients on one computer are two
 * connections, each with the access a person chose for it. Sharing a directory
 * would let connecting the second quietly replace the first one's access with
 * its own. Connecting the same connection again (to rotate its access) lands
 * in the same directory, so the client keeps working.
 */
export function defaultDirectory(apiUrl: string, connectionId: string, home = homedir()): string {
  return join(installationDirectory(apiUrl, home), connectionId.replace(/[^A-Za-z0-9_-]+/g, "-") || "connection");
}

/** `~/.trace/mcp/<host>` — where this computer keeps its connections to one installation. */
export function installationDirectory(apiUrl: string, home = homedir()): string {
  const host = new URL(apiUrl).host.toLowerCase().replace(/[^a-z0-9.-]+/g, "-");
  return join(home, ".trace", "mcp", host);
}

export function saveConnection(dir: string, stored: StoredConnection, token: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  // Written closed, then filled: the token is never in a file anyone else can read, even for a moment.
  const tokenPath = join(dir, "token");
  writeFileSync(tokenPath, "", { mode: 0o600 });
  chmodSync(tokenPath, 0o600);
  writeFileSync(tokenPath, `${token}\n`, { mode: 0o600 });
  writeFileSync(join(dir, "connection.json"), `${JSON.stringify(stored, null, 2)}\n`, { mode: 0o644 });
}

export function loadFromDirectory(dir: string): Connection {
  const directory = resolve(dir);
  const file = join(directory, "connection.json");
  if (!existsSync(file)) throw new ConfigurationError(`There is no TRACE connection in ${directory}. ${HOW_TO_CONNECT}`);
  let stored: StoredConnection;
  try {
    stored = JSON.parse(readFileSync(file, "utf8")) as StoredConnection;
  } catch {
    throw new ConfigurationError(`${file} cannot be read as a connection. ${HOW_TO_CONNECT}`);
  }
  if (typeof stored.apiUrl !== "string" || !/^https?:\/\//.test(stored.apiUrl)) throw new ConfigurationError(`${file} does not say where TRACE is. ${HOW_TO_CONNECT}`);
  const tokenPath = join(directory, "token");
  if (!existsSync(tokenPath)) throw new ConfigurationError(`This connection has no token (${tokenPath} is missing). ${HOW_TO_CONNECT}`);
  if (process.platform !== "win32" && (statSync(tokenPath).mode & 0o077) !== 0) {
    throw new ConfigurationError(`${tokenPath} can be read by other users of this computer. Fix that (chmod 600 "${tokenPath}") or connect again — this bridge will not use it as it is.`);
  }
  const token = readFileSync(tokenPath, "utf8").trim();
  if (!token) throw new ConfigurationError(`This connection's token file is empty. ${HOW_TO_CONNECT}`);
  const caFile = stored.caFile ? join(directory, stored.caFile) : undefined;
  if (caFile && !existsSync(caFile)) throw new ConfigurationError(`This connection names a certificate authority (${caFile}) that is not there. ${HOW_TO_CONNECT}`);
  return { apiUrl: trimSlashes(stored.apiUrl), token, caFile, source: directory };
}

/**
 * A connection given through the environment — how this bridge was
 * configured before connections existed, and still a fine way to run it
 * by hand. The older names keep working.
 */
export function loadFromEnvironment(env: NodeJS.ProcessEnv = process.env): Connection {
  const apiUrl = env.TRACE_API_URL ?? env.TRACE_API_BASE_URL;
  const tokenFile = env.TRACE_TOKEN_FILE;
  const token = tokenFile ? readTokenFile(tokenFile) : (env.TRACE_TOKEN ?? env.TRACE_MCP_SERVICE_TOKEN);
  if (!apiUrl && !token) throw new ConfigurationError(`This bridge has not been connected to a TRACE installation. ${HOW_TO_CONNECT}`);
  if (!token) throw new ConfigurationError(`This bridge was given an address but no token. ${HOW_TO_CONNECT}`);
  const caFile = env.TRACE_CA_FILE;
  if (caFile && !existsSync(caFile)) throw new ConfigurationError(`TRACE_CA_FILE names a file that is not there (${caFile}).`);
  // With nothing said, the development default: an API run from source on this machine.
  return { apiUrl: trimSlashes(apiUrl ?? "http://localhost:4000"), token, caFile: caFile || undefined, source: "the environment" };
}

function readTokenFile(path: string): string {
  if (!existsSync(path)) throw new ConfigurationError(`TRACE_TOKEN_FILE names a file that is not there (${path}).`);
  return readFileSync(path, "utf8").trim();
}
