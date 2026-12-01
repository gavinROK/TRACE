#!/usr/bin/env node
/**
 * Starts the TRACE API for the browser tests: migrates a throwaway
 * database, loads the demonstration network into it, and runs the API
 * against it.
 *
 * It refuses any database that is not local and not named *_test, so it
 * cannot be pointed at a database someone cares about. The key that
 * encrypts stored credentials is made up for the run and never written
 * anywhere; nothing here reads or uses the developer's own settings.
 */
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const api = join(repo, "apps/api");
// A workspace's tools are installed beside it or at the repository root, depending on what else needs them.
const bin = (name) => [join(api, "node_modules/.bin", name), join(repo, "node_modules/.bin", name)].find((path) => existsSync(path)) ?? name;

function refuse(message) {
  console.error(`start-api: ${message}`);
  process.exit(1);
}

const databaseUrl = process.env.TRACE_E2E_DATABASE_URL;
if (!databaseUrl) refuse("TRACE_E2E_DATABASE_URL is not set. It names the throwaway database the browser tests may use.");
const target = new URL(databaseUrl);
if (!["127.0.0.1", "localhost", "[::1]"].includes(target.hostname)) refuse("the browser tests only use a database on this machine.");
if (!target.pathname.slice(1).endsWith("_test")) refuse("the browser tests only use a database whose name ends in _test.");

const port = process.env.TRACE_E2E_API_PORT ?? "4210";
const webOrigin = process.env.TRACE_E2E_WEB_ORIGIN ?? "http://localhost:3210";

// Only what the API needs, stated here — not whatever the shell happened to carry.
const env = {
  PATH: process.env.PATH ?? "",
  HOME: process.env.HOME ?? "",
  TMPDIR: process.env.TMPDIR ?? tmpdir(),
  LANG: process.env.LANG ?? "en_US.UTF-8",
  NODE_ENV: "development",
  DATABASE_URL: databaseUrl,
  PORT: port,
  TRACE_WEB_ORIGIN: webOrigin,
  TRACE_MASTER_KEY: randomBytes(32).toString("base64"),
  TRACE_MCP_SERVICE_TOKEN: randomBytes(32).toString("base64url"),
  // The demonstration network's range: reserved for documentation, never routed.
  TRACE_DISCOVERY_SCOPES: "192.0.2.0/24",
  ANTHROPIC_API_KEY: "",
};

function run(label, command, args, cwd) {
  const result = spawnSync(command, args, { cwd, env, stdio: ["ignore", "inherit", "inherit"] });
  if (result.error) refuse(`${label} could not be started: ${result.error.message}`);
  if (result.status !== 0) refuse(`${label} failed (exit ${result.status ?? result.signal}).`);
}

run("applying migrations", bin("prisma"), ["migrate", "deploy"], api);
run("loading the demonstration network", bin("tsx"), ["prisma/seed-demo.ts"], api);

// Started from an empty directory, so no settings file is picked up from wherever this was run.
// tsx finds its TypeScript settings from where it is run, so it is told where they are.
const child = spawn(bin("tsx"), ["--tsconfig", join(api, "tsconfig.json"), join(api, "src/main.ts")], { cwd: mkdtempSync(join(tmpdir(), "trace-e2e-")), env, stdio: "inherit" });
const stop = () => child.kill("SIGTERM");
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
process.on("exit", stop);
child.on("exit", (code) => process.exit(code ?? 0));
