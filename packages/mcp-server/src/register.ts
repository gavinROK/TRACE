import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

/**
 * Telling an MCP client about this bridge.
 *
 * Whatever is already in the client's configuration is the user's. It
 * is copied aside before anything is changed, every other server in it
 * is left exactly as it was, and a file that cannot be read as JSON is
 * not touched at all.
 */
export interface ServerEntry {
  command: string;
  args: string[];
}

export type RegisterOutcome =
  | { status: "registered"; path: string; backup: string | null; replaced: boolean }
  | { status: "not-installed"; path: string }
  | { status: "failed"; path: string; reason: string };

export function claudeDesktopConfigPath(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env, home = homedir()): string {
  if (platform === "darwin") return join(home, "Library", "Application Support", "Claude", "claude_desktop_config.json");
  if (platform === "win32") return join(env.APPDATA ?? join(home, "AppData", "Roaming"), "Claude", "claude_desktop_config.json");
  return join(env.XDG_CONFIG_HOME ?? join(home, ".config"), "Claude", "claude_desktop_config.json");
}

const stamp = (now: Date) => now.toISOString().replace(/[-:]/g, "").replace(/\..*$/, "Z");

/** Adds or replaces one entry under `mcpServers` in a JSON configuration file. */
export function registerInJsonConfig(path: string, name: string, entry: ServerEntry, now = new Date()): RegisterOutcome {
  const directory = dirname(path);
  if (!existsSync(path)) {
    // No file and no directory: the client is not installed here. Its directory is not made up for it.
    if (!existsSync(directory)) return { status: "not-installed", path };
    writeFileSync(path, `${JSON.stringify({ mcpServers: { [name]: entry } }, null, 2)}\n`, { mode: 0o600 });
    return { status: "registered", path, backup: null, replaced: false };
  }

  const original = readFileSync(path, "utf8");
  let config: Record<string, unknown>;
  try {
    const parsed: unknown = original.trim() === "" ? {} : JSON.parse(original);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error("not an object");
    config = parsed as Record<string, unknown>;
  } catch {
    return { status: "failed", path, reason: "it is not valid JSON, so it was left exactly as it is. Fix or remove it, then connect again" };
  }
  const servers = config.mcpServers;
  if (servers !== undefined && (typeof servers !== "object" || servers === null || Array.isArray(servers))) {
    return { status: "failed", path, reason: 'its "mcpServers" is not a list of servers, so it was left exactly as it is' };
  }

  const backup = `${path}.backup-${stamp(now)}`;
  copyFileSync(path, backup);
  const existing = (servers ?? {}) as Record<string, unknown>;
  const replaced = Object.prototype.hasOwnProperty.call(existing, name);
  const next = { ...config, mcpServers: { ...existing, [name]: entry } };
  // Written beside the original and moved into place, so a crash cannot leave half a file.
  const temporary = `${path}.trace-tmp`;
  writeFileSync(temporary, `${JSON.stringify(next, null, 2)}\n`, { mode: statSync(path).mode & 0o777 });
  renameSync(temporary, path);
  return { status: "registered", path, backup, replaced };
}

export function registerClaudeDesktop(name: string, entry: ServerEntry, path = claudeDesktopConfigPath()): RegisterOutcome {
  try {
    return registerInJsonConfig(path, name, entry);
  } catch (error) {
    return { status: "failed", path, reason: error instanceof Error ? error.message : String(error) };
  }
}

/** The command that adds this bridge to Claude Code for every project of this user. */
export function claudeCodeCommand(name: string, entry: ServerEntry): string[] {
  return ["mcp", "add", "--transport", "stdio", "--scope", "user", name, "--", entry.command, ...entry.args];
}

/**
 * Claude Code keeps its own configuration and has its own command for
 * changing it; this uses that command rather than editing its file. The
 * file is copied aside first all the same.
 */
export function registerClaudeCode(name: string, entry: ServerEntry, home = homedir()): RegisterOutcome {
  const config = join(home, ".claude.json");
  const found = spawnSync("claude", ["--version"], { encoding: "utf8", env: process.env });
  if (found.error || found.status !== 0) return { status: "not-installed", path: config };
  let backup: string | null = null;
  if (existsSync(config)) {
    backup = `${config}.backup-${stamp(new Date())}`;
    copyFileSync(config, backup);
  }
  // Replacing an entry of the same name: remove it first. It not being there is not an error.
  const removed = spawnSync("claude", ["mcp", "remove", name, "--scope", "user"], { encoding: "utf8", env: process.env });
  const added = spawnSync("claude", claudeCodeCommand(name, entry), { encoding: "utf8", env: process.env });
  if (added.error || added.status !== 0) {
    return { status: "failed", path: config, reason: (added.stderr || added.stdout || added.error?.message || "claude mcp add failed").trim().split("\n")[0] };
  }
  return { status: "registered", path: config, backup, replaced: removed.status === 0 };
}

export function ensureDirectory(path: string): void {
  mkdirSync(path, { recursive: true, mode: 0o700 });
}
