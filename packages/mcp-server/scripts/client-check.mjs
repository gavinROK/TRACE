// A real MCP client, for tests: starts a server exactly as an MCP client's
// configuration says to (the same command, arguments and nothing else),
// speaks MCP to it over stdio, and reports what came back.
//
//   node client-check.mjs <configuration.json> <server name> ['tool {"json":"arguments"}' …]
//
// Prints one JSON object: the tools the server offers, and for each call
// whether it succeeded and the text of its answer. Never prints a token:
// it is never given one — the server holds its own.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { readFileSync } from "node:fs";

const [configPath, serverName, ...calls] = process.argv.slice(2);
const entry = JSON.parse(readFileSync(configPath, "utf8")).mcpServers?.[serverName];
if (!entry) {
  console.log(JSON.stringify({ started: false, error: `no server named ${serverName} in ${configPath}` }));
  process.exit(1);
}

const transport = new StdioClientTransport({ command: entry.command, args: entry.args ?? [], env: entry.env, stderr: "pipe" });
const client = new Client({ name: "trace-client-check", version: "1.0.0" });
const report = { started: false, server: null, tools: [], calls: [] };
try {
  await client.connect(transport);
  report.started = true;
  report.server = client.getServerVersion() ?? null;
  report.tools = (await client.listTools()).tools.map((tool) => tool.name).sort();
  for (const call of calls) {
    const space = call.indexOf(" ");
    const name = space === -1 ? call : call.slice(0, space);
    const args = space === -1 ? {} : JSON.parse(call.slice(space + 1));
    try {
      const result = await client.callTool({ name, arguments: args });
      const text = (result.content ?? []).map((part) => (part.type === "text" ? part.text : "")).join("\n");
      report.calls.push({ tool: name, ok: result.isError !== true, text });
    } catch (error) {
      report.calls.push({ tool: name, ok: false, text: error instanceof Error ? error.message : String(error) });
    }
  }
} catch (error) {
  report.error = error instanceof Error ? error.message : String(error);
} finally {
  await client.close().catch(() => undefined);
}
console.log(JSON.stringify(report));
process.exit(report.started ? 0 : 1);
