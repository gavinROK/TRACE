import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { copyFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { ConfigurationError, defaultDirectory, installationDirectory, loadFromDirectory, loadFromEnvironment, saveConnection, trimSlashes, type Connection } from "./connection";
import { checkConnection, describe, type CheckResult } from "./diagnose";
import { enroll, EnrollmentError } from "./enroll";
import { createHttpFetch } from "./http";
import { claudeCodeCommand, claudeDesktopConfigPath, ensureDirectory, registerClaudeCode, registerClaudeDesktop, type RegisterOutcome, type ServerEntry } from "./register";
import { createServer } from "./server";
import { TraceClient } from "./trace-client";
import { BRIDGE_VERSION } from "./version";

const HELP = `trace-mcp ${BRIDGE_VERSION} — connects an MCP client (Claude Desktop, Claude Code, …) to a TRACE installation.

  trace-mcp connect --url <TRACE API address> --code <setup code> [--cacert <file>]
                    [--client claude-desktop|claude-code|all|none] [--name trace] [--dir <directory>]
      Exchange a setup code from TRACE (Settings → Integrations) for this connection's access,
      check that it works, and add it to the client's configuration — after copying that aside.

  trace-mcp check [--dir <directory>] [--json]
      Check a connection, stage by stage, and say what is wrong if something is.
      Run from the copy kept in a connection's directory, it checks that connection.

  trace-mcp serve [--dir <directory>]
      Run as an MCP server over stdio. This is what an MCP client starts.

  trace-mcp version
`;

interface Io {
  out: (line: string) => void;
  err: (line: string) => void;
}

/** Where this bridge is running from, and with which Node. Stated, so a test can say otherwise. */
export interface Runtime {
  scriptPath: string;
  execPath: string;
  /** The user's home directory: where connections are kept and where clients keep their configuration. */
  home: string;
  /**
   * The environment: a setup code handed over by the installer, an existing connection's settings, and where
   * this user's programs keep their configuration (XDG_CONFIG_HOME, APPDATA). Stated here rather than read
   * from the process wherever it is needed, so that a test which says "this is the home directory" cannot
   * still reach the real person's configuration through a variable it did not think of.
   */
  env: NodeJS.ProcessEnv;
}

type Flags = Record<string, string | true>;

export function parseArgs(argv: string[]): { command: string; flags: Flags } {
  const flags: Flags = {};
  let command = "";
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg.startsWith("--")) {
      const [name, inline] = arg.slice(2).split(/=(.*)/s, 2);
      if (inline !== undefined) flags[name] = inline;
      else if (index + 1 < argv.length && !argv[index + 1].startsWith("--")) flags[name] = argv[++index];
      else flags[name] = true;
    } else if (!command) command = arg;
  }
  return { command, flags };
}

const text = (flags: Flags, name: string): string | undefined => (typeof flags[name] === "string" ? (flags[name] as string) : undefined);

/**
 * Which connection a command is about: the directory it was told, else what the
 * environment says, else — when the environment says nothing and this bridge is
 * the copy kept inside a connection's own directory — that connection. So
 * `node ~/.trace/mcp/<host>/<connection>/trace-mcp.cjs check` needs no flags.
 */
function resolveConnection(flags: Flags, runtime: Runtime): Connection {
  const env = runtime.env;
  const dir = text(flags, "dir");
  if (dir) return loadFromDirectory(dir);
  const saysSomething = Boolean(env.TRACE_API_URL ?? env.TRACE_API_BASE_URL ?? env.TRACE_TOKEN_FILE ?? env.TRACE_TOKEN ?? env.TRACE_MCP_SERVICE_TOKEN);
  const beside = runtime.scriptPath ? dirname(resolve(runtime.scriptPath)) : "";
  if (!saysSomething && beside && existsSync(join(beside, "connection.json"))) return loadFromDirectory(beside);
  return loadFromEnvironment(env);
}

/** Plain http is for an API run from source on this machine. Anything else is reached over HTTPS. */
function assertAcceptableAddress(apiUrl: string): void {
  const url = new URL(apiUrl);
  if (url.protocol === "https:") return;
  if (url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) return;
  throw new ConfigurationError(`"${apiUrl}" is not an address a token should be sent to: TRACE is reached over https (plain http only on this computer itself).`);
}

function printCheck(result: CheckResult, io: Io): void {
  for (const step of result.steps) io.out(`  ${step.ok ? "ok  " : "FAIL"}  ${step.name}: ${step.detail}`);
  if (result.identity) {
    const identity = result.identity;
    const parts = [
      identity.organization ? `organization ${identity.organization}` : null,
      identity.environments?.length ? `sees ${identity.environments.join(", ")}` : null,
      identity.capabilities?.length ? `may ${identity.capabilities.join(", ")}` : null,
      identity.expiresAt ? `until ${new Date(identity.expiresAt).toISOString().slice(0, 10)}` : null,
    ].filter(Boolean);
    if (parts.length > 0) io.out(`        ${parts.join(" · ")}`);
  }
  if (result.diagnosis) {
    io.out("");
    io.out(`What is wrong (${result.diagnosis.kind}): ${result.diagnosis.summary}`);
    if (result.diagnosis.advice) io.out(`What to do: ${result.diagnosis.advice}`);
  }
}

function describeOutcome(client: string, outcome: RegisterOutcome): string {
  if (outcome.status === "registered") {
    const how = outcome.replaced ? "updated its existing TRACE entry" : "added";
    return `${client}: ${how} in ${outcome.path}${outcome.backup ? `\n    (the previous configuration is kept at ${outcome.backup})` : ""}`;
  }
  if (outcome.status === "not-installed") return `${client}: not found on this computer — nothing was changed.`;
  return `${client}: ${outcome.path} was not changed — ${outcome.reason}.`;
}

async function connect(flags: Flags, io: Io, runtime: Runtime): Promise<number> {
  const rawUrl = text(flags, "url");
  // By flag, or — as the installer passes it — by environment, where other users of this computer cannot list it.
  const code = text(flags, "code") ?? runtime.env.TRACE_SETUP_CODE;
  if (!rawUrl || !code) {
    io.err("connect needs --url and --code. Both come from TRACE: Settings → Integrations → Connect a client.");
    return 2;
  }
  const apiUrl = trimSlashes(rawUrl);
  assertAcceptableAddress(apiUrl);
  let cacert = text(flags, "cacert");
  if (cacert && !existsSync(cacert)) throw new ConfigurationError(`--cacert names a file that is not there (${cacert}).`);
  // Not given one, but this terminal's Node was told to trust extra authorities: they are kept with the
  // connection, and said so — the application that starts this bridge later will not have that variable.
  const ambient = runtime.env.NODE_EXTRA_CA_CERTS;
  if (!cacert && ambient && existsSync(ambient)) {
    cacert = ambient;
    io.out(`Using the certificate authorities this terminal trusts (NODE_EXTRA_CA_CERTS); they are kept with the connection.`);
  }
  const told = text(flags, "dir");
  // A setup code works once. Whatever could stop the connection being kept is found out before it is spent.
  ensureDirectory(told ? resolve(told) : installationDirectory(apiUrl, runtime.home));

  const enrollment = await enroll(apiUrl, code, createHttpFetch({ caFile: cacert }), Boolean(cacert));

  // Each connection has its own directory: connecting a second client never changes what the first may do.
  const dir = resolve(told ?? defaultDirectory(apiUrl, enrollment.connection.id, runtime.home));
  ensureDirectory(dir);
  // The installation's own certificate authority, when it has one, is kept with the connection.
  let caName: string | null = null;
  if (cacert) {
    caName = "ca.crt";
    if (resolve(cacert) !== join(dir, caName)) copyFileSync(cacert, join(dir, caName));
  }
  const fetch = createHttpFetch({ caFile: caName ? join(dir, caName) : undefined });

  // The client will run the bridge this TRACE served — kept beside the connection, not wherever it was downloaded to.
  const running = resolve(runtime.scriptPath);
  let bridge = running;
  if (running.endsWith(".cjs")) {
    bridge = join(dir, "trace-mcp.cjs");
    if (running !== bridge) copyFileSync(running, bridge);
  }

  saveConnection(dir, { apiUrl, caFile: caName, clientId: enrollment.connection.id, name: enrollment.connection.name, connectedAt: new Date().toISOString() }, enrollment.token);
  io.out(`Connected to TRACE ${enrollment.server.version} at ${new URL(apiUrl).host} as "${enrollment.connection.name}".`);

  const result = await checkConnection(apiUrl, enrollment.token, fetch, Boolean(caName));
  printCheck(result, io);
  if (!result.ok) return 1;

  const entry: ServerEntry = { command: text(flags, "node") ?? runtime.execPath, args: [bridge, "serve", "--dir", dir] };
  const name = text(flags, "name") ?? "trace";
  const which = text(flags, "client") ?? "all";
  io.out("");
  let registered = 0;
  if (which === "all" || which === "claude-desktop") {
    const outcome = registerClaudeDesktop(name, entry, claudeDesktopConfigPath(process.platform, runtime.env, runtime.home));
    if (outcome.status === "registered") registered++;
    if (which === "claude-desktop" || outcome.status !== "not-installed") io.out(describeOutcome("Claude Desktop", outcome));
    if (outcome.status === "registered") io.out("    Quit and reopen Claude Desktop to load it.");
  }
  if (which === "all" || which === "claude-code") {
    const outcome = registerClaudeCode(name, entry, runtime.home, runtime.env);
    if (outcome.status === "registered") registered++;
    if (which === "claude-code" || outcome.status !== "not-installed") io.out(describeOutcome("Claude Code", outcome));
    if (outcome.status === "not-installed" && which === "claude-code") io.out(`    When it is installed: claude ${claudeCodeCommand(name, entry).map(quote).join(" ")}`);
  }
  if (registered === 0) {
    io.out("No MCP client was changed. To add this connection to one yourself, give it this server:");
    io.out(JSON.stringify({ [name]: entry }, null, 2));
  }
  io.out("");
  io.out(`The connection is kept in ${dir}. Nothing secret was written anywhere else.`);
  io.out(`To check it later: ${quote(runtime.execPath)} ${quote(bridge)} check${bridge === join(dir, "trace-mcp.cjs") ? "" : ` --dir ${quote(dir)}`}`);
  return 0;
}

const quote = (value: string): string => (/^[\w@%+=:,./-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`);

async function check(flags: Flags, io: Io, runtime: Runtime): Promise<number> {
  const connection = resolveConnection(flags, runtime);
  const fetch = createHttpFetch({ caFile: connection.caFile, timeoutMs: 15_000 });
  const result = await checkConnection(connection.apiUrl, connection.token, fetch, Boolean(connection.caFile));
  if (flags.json === true) {
    io.out(JSON.stringify({ ok: result.ok, address: connection.apiUrl, bridge: BRIDGE_VERSION, steps: result.steps, diagnosis: result.diagnosis ?? null, identity: result.identity ?? null }, null, 2));
  } else {
    io.out(`TRACE at ${connection.apiUrl} (connection from ${connection.source}; bridge ${BRIDGE_VERSION})`);
    printCheck(result, io);
    if (result.ok) io.out("\nThis connection works.");
  }
  return result.ok ? 0 : 1;
}

async function serve(flags: Flags, io: Io, runtime: Runtime): Promise<number> {
  const connection = resolveConnection(flags, runtime);
  const client = new TraceClient({
    baseUrl: connection.apiUrl,
    serviceToken: connection.token,
    fetch: createHttpFetch({ caFile: connection.caFile }),
    hasCa: Boolean(connection.caFile),
  });
  const server = createServer(client);
  await server.connect(new StdioServerTransport());

  // Introduce this bridge to TRACE without making the client wait for it. If the two do not go
  // together, every tool says so plainly instead of failing in some stranger way later.
  void client
    .handshake()
    .then((handshake) => {
      if (handshake.bridge?.compatible === false) {
        const message = handshake.bridge.message ?? `This bridge (${BRIDGE_VERSION}) does not work with this TRACE.`;
        client.block(`${message} Connect again from TRACE: Settings → Integrations → Connect a client.`);
        io.err(`trace-mcp: ${message}`);
      }
    })
    .catch((error: unknown) => io.err(`trace-mcp: ${error instanceof Error ? error.message : String(error)}`));
  return -1; // keeps running: the transport holds the process open
}

/** Runs one command. Returns the exit code, or -1 to keep the process alive (serving). */
export async function run(
  argv: string[],
  io: Io = { out: (line) => process.stdout.write(`${line}\n`), err: (line) => process.stderr.write(`${line}\n`) },
  runtime: Runtime = { scriptPath: process.argv[1] ?? "", execPath: process.execPath, home: homedir(), env: process.env },
): Promise<number> {
  const { command, flags } = parseArgs(argv);
  try {
    if (flags.help === true || command === "help") {
      io.out(HELP);
      return 0;
    }
    if (command === "version" || flags.version === true) {
      io.out(BRIDGE_VERSION);
      return 0;
    }
    if (command === "connect") return await connect(flags, io, runtime);
    if (command === "check") return await check(flags, io, runtime);
    if (command === "serve" || command === "") return await serve(flags, io, runtime);
    io.err(`trace-mcp: "${command}" is not something it does.\n\n${HELP}`);
    return 2;
  } catch (error) {
    if (error instanceof ConfigurationError || error instanceof EnrollmentError) io.err(`trace-mcp: ${error.message}`);
    else io.err(`trace-mcp: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}

export { describe };
