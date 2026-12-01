import { chmodSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigurationError, defaultDirectory, loadFromDirectory, loadFromEnvironment, saveConnection } from "./connection";

const TOKEN = "trace_" + "t".repeat(43);
const dir = () => mkdtempSync(join(tmpdir(), "trace-connection-"));

describe("where a connection is kept", () => {
  it("has one directory per connection, under the installation it belongs to", () => {
    expect(defaultDirectory("https://trace.home.arpa:8443/trace-api", "cmabc123", "/Users/x")).toBe("/Users/x/.trace/mcp/trace.home.arpa-8443/cmabc123");
    expect(defaultDirectory("http://localhost:4000", "cmabc123", "/Users/x")).toBe("/Users/x/.trace/mcp/localhost-4000/cmabc123");
    // Two connections to one installation never share a directory; nothing in an identifier can climb out of it.
    expect(defaultDirectory("http://localhost:4000", "other", "/Users/x")).not.toBe(defaultDirectory("http://localhost:4000", "cmabc123", "/Users/x"));
    expect(defaultDirectory("http://localhost:4000", "../../etc", "/Users/x")).toBe("/Users/x/.trace/mcp/localhost-4000/-etc");
  });

  it("keeps the token in a file only this user can read, and out of everything else", () => {
    const where = dir();
    saveConnection(where, { apiUrl: "https://trace.example/trace-api", caFile: null, name: "laptop" }, TOKEN);
    expect(statSync(join(where, "token")).mode & 0o777).toBe(0o600);
    expect(readFileSync(join(where, "connection.json"), "utf8")).not.toContain(TOKEN);
    expect(loadFromDirectory(where)).toMatchObject({ apiUrl: "https://trace.example/trace-api", token: TOKEN, caFile: undefined });
  });

  it("refuses a token file other users of the computer can read", () => {
    const where = dir();
    saveConnection(where, { apiUrl: "https://trace.example/trace-api", caFile: null }, TOKEN);
    chmodSync(join(where, "token"), 0o644);
    expect(() => loadFromDirectory(where)).toThrow(/can be read by other users/);
  });

  it("says what is missing, and where to get it, in words", () => {
    expect(() => loadFromDirectory(dir())).toThrow(/There is no TRACE connection in/);
    const where = dir();
    writeFileSync(join(where, "connection.json"), JSON.stringify({ apiUrl: "https://trace.example/trace-api", caFile: "ca.crt" }));
    expect(() => loadFromDirectory(where)).toThrow(/has no token/);
    writeFileSync(join(where, "token"), `${TOKEN}\n`, { mode: 0o600 });
    expect(() => loadFromDirectory(where)).toThrow(/certificate authority .* that is not there/);
    for (const attempt of [() => loadFromDirectory(dir()), () => loadFromEnvironment({})]) {
      expect(attempt).toThrow(ConfigurationError);
      expect(attempt).toThrow(/Settings → Integrations/);
    }
  });

  it("still takes a connection from the environment, under the old names too", () => {
    expect(loadFromEnvironment({ TRACE_API_BASE_URL: "https://trace.example/trace-api/", TRACE_MCP_SERVICE_TOKEN: "legacy" })).toMatchObject({ apiUrl: "https://trace.example/trace-api", token: "legacy" });
    expect(loadFromEnvironment({ TRACE_API_URL: "https://a.example", TRACE_TOKEN: TOKEN })).toMatchObject({ apiUrl: "https://a.example", token: TOKEN });
    // With only a token, the development default — an API run from source on this machine.
    expect(loadFromEnvironment({ TRACE_MCP_SERVICE_TOKEN: "legacy" }).apiUrl).toBe("http://localhost:4000");
  });
});
