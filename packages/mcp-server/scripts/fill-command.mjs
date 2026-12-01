// Fills TRACE's connect-command template the way the Settings page does,
// for tests and for anyone scripting a connection.
//
//   node fill-command.mjs <status.json> <api address> <setup code> <client> [certificate authority file]
//
// <status.json> is what GET /infra/mcp/status answered. Prints the command.
import { readFileSync } from "node:fs";

const [statusFile, url, code, client, caFile] = process.argv.slice(2);
const { commands } = JSON.parse(readFileSync(statusFile, "utf8"));
const ca = caFile ? readFileSync(caFile, "utf8").trim() : "";
const values = { URL: url, CODE: code, CLIENT: client, CA: ca };
for (const [key, value] of Object.entries(values)) {
  if (/['\\\u0000-\u0008\u000b-\u001f]/.test(value)) {
    console.error(`${key} cannot be placed in a command safely`);
    process.exit(1);
  }
}
process.stdout.write(`${(ca ? commands.localCa : commands.publicTls).replace(/\{(URL|CODE|CLIENT|CA)\}/g, (_, key) => values[key])}\n`);
