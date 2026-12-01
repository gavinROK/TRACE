import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claudeCodeCommand, claudeDesktopConfigPath, registerClaudeCode, registerInJsonConfig } from "./register";

const ENTRY = { command: "/opt/homebrew/bin/node", args: ["/Users/x/.trace/mcp/host/trace-mcp.cjs", "serve", "--dir", "/Users/x/.trace/mcp/host"] };
const NOW = new Date("2026-11-30T17:00:00Z");

function configDir() {
  const home = mkdtempSync(join(tmpdir(), "trace-register-"));
  const dir = join(home, "Claude");
  mkdirSync(dir);
  return { home, path: join(dir, "claude_desktop_config.json") };
}

describe("adding this bridge to a client's configuration", () => {
  it("keeps every other server exactly as it was, and copies the file aside first", () => {
    const { path } = configDir();
    const before = { globalShortcut: "Cmd+Space", mcpServers: { filesystem: { command: "npx", args: ["-y", "@modelcontextprotocol/server-filesystem", "/Users/x/Documents"], env: { KEEP: "me" } } } };
    writeFileSync(path, JSON.stringify(before, null, 2));

    const outcome = registerInJsonConfig(path, "trace", ENTRY, NOW);
    expect(outcome).toMatchObject({ status: "registered", replaced: false, backup: `${path}.backup-20261130T170000Z` });
    const after = JSON.parse(readFileSync(path, "utf8"));
    expect(after.globalShortcut).toBe("Cmd+Space");
    expect(after.mcpServers.filesystem).toEqual(before.mcpServers.filesystem);
    expect(after.mcpServers.trace).toEqual(ENTRY);
    // The copy is the file as it was, byte for byte.
    expect(readFileSync(`${path}.backup-20261130T170000Z`, "utf8")).toBe(JSON.stringify(before, null, 2));
  });

  it("replaces only its own entry when run again, and says so", () => {
    const { path } = configDir();
    writeFileSync(path, JSON.stringify({ mcpServers: { trace: { command: "node", args: ["/old/dist/index.js"], env: { TRACE_MCP_SERVICE_TOKEN: "an-old-token", TRACE_API_BASE_URL: "http://localhost:4000" } }, other: { command: "x", args: [] } } }));
    const outcome = registerInJsonConfig(path, "trace", ENTRY, NOW);
    expect(outcome).toMatchObject({ status: "registered", replaced: true });
    const after = JSON.parse(readFileSync(path, "utf8"));
    expect(after.mcpServers).toEqual({ trace: ENTRY, other: { command: "x", args: [] } });
    // What it writes holds no secret: the token lives in its own file, not in the client's configuration.
    expect(JSON.stringify(after.mcpServers.trace)).not.toMatch(/token|TOKEN|env/);
  });

  it("does not touch a file it cannot read as JSON", () => {
    const { path } = configDir();
    writeFileSync(path, '{ "mcpServers": { "half": ');
    const outcome = registerInJsonConfig(path, "trace", ENTRY, NOW);
    expect(outcome).toMatchObject({ status: "failed" });
    expect(readFileSync(path, "utf8")).toBe('{ "mcpServers": { "half": ');
    expect(readdirSync(join(path, "..")).filter((name) => name.includes("backup"))).toEqual([]);
  });

  it("does not touch a file whose list of servers is not a list of servers", () => {
    const { path } = configDir();
    writeFileSync(path, JSON.stringify({ mcpServers: ["not", "an", "object"] }));
    expect(registerInJsonConfig(path, "trace", ENTRY, NOW).status).toBe("failed");
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ mcpServers: ["not", "an", "object"] });
  });

  it("creates the file when the client is installed but has no configuration yet", () => {
    const { path } = configDir();
    expect(registerInJsonConfig(path, "trace", ENTRY, NOW)).toMatchObject({ status: "registered", backup: null });
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ mcpServers: { trace: ENTRY } });
  });

  it("does not invent a client that is not installed", () => {
    const home = mkdtempSync(join(tmpdir(), "trace-register-"));
    const path = join(home, "Claude", "claude_desktop_config.json");
    expect(registerInJsonConfig(path, "trace", ENTRY, NOW)).toEqual({ status: "not-installed", path });
    expect(existsSync(join(home, "Claude"))).toBe(false);
  });

  it("knows where Claude Desktop keeps its configuration on each system", () => {
    expect(claudeDesktopConfigPath("darwin", {}, "/Users/x")).toBe("/Users/x/Library/Application Support/Claude/claude_desktop_config.json");
    expect(claudeDesktopConfigPath("linux", {}, "/home/x")).toBe("/home/x/.config/Claude/claude_desktop_config.json");
    expect(claudeDesktopConfigPath("win32", { APPDATA: "C:\\Users\\x\\AppData\\Roaming" }, "C:\\Users\\x")).toContain("Claude");
  });
});

describe("adding this bridge to Claude Code", () => {
  it("uses Claude Code's own command, for every project of this user, with nothing secret in it", () => {
    expect(claudeCodeCommand("trace", ENTRY)).toEqual(["mcp", "add", "--transport", "stdio", "--scope", "user", "trace", "--", ENTRY.command, ...ENTRY.args]);
  });

  it("copies Claude Code's configuration aside, then asks Claude Code to add the server", () => {
    // A stand-in for the `claude` command that records what it was asked.
    const home = mkdtempSync(join(tmpdir(), "trace-claude-"));
    const bin = join(home, "bin");
    mkdirSync(bin);
    const log = join(home, "calls.log");
    writeFileSync(join(bin, "claude"), `#!/bin/sh\nprintf '%s\\n' "$*" >> "${log}"\nexit 0\n`);
    chmodSync(join(bin, "claude"), 0o755);
    writeFileSync(join(home, ".claude.json"), '{"existing":true}');
    const originalPath = process.env.PATH;
    process.env.PATH = `${bin}:${originalPath}`;
    try {
      const outcome = registerClaudeCode("trace", ENTRY, home);
      expect(outcome.status).toBe("registered");
      const calls = readFileSync(log, "utf8").trim().split("\n");
      expect(calls[calls.length - 1]).toBe(`mcp add --transport stdio --scope user trace -- ${ENTRY.command} ${ENTRY.args.join(" ")}`);
      const backups = readdirSync(home).filter((name) => name.startsWith(".claude.json.backup-"));
      expect(backups).toHaveLength(1);
      expect(readFileSync(join(home, backups[0]), "utf8")).toBe('{"existing":true}');
    } finally {
      process.env.PATH = originalPath;
    }
  });
});
