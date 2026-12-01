// Builds the bridge TRACE serves to MCP clients: one self-contained file
// (no node_modules, no build step on the user's machine), stamped with the
// TRACE version it was built with, beside the installer and a manifest
// that says exactly what was built.
import { build } from "esbuild";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const pkg = join(here, "..");
const out = join(pkg, "dist", "bundle");
const version = (process.env.TRACE_VERSION || readFileSync(join(pkg, "..", "..", "VERSION"), "utf8")).trim();
if (!/^\d+\.\d+\.\d+/.test(version)) throw new Error(`VERSION does not hold a version: "${version}"`);

mkdirSync(out, { recursive: true });
const file = join(out, "trace-mcp.cjs");
await build({
  entryPoints: [join(pkg, "src", "index.ts")],
  outfile: file,
  bundle: true,
  platform: "node",
  format: "cjs",
  target: "node18",
  define: { __TRACE_BRIDGE_VERSION__: JSON.stringify(version) },
  legalComments: "none",
  logLevel: "warning",
});
chmodSync(file, 0o755);
copyFileSync(join(pkg, "install.sh"), join(out, "install.sh"));

const bytes = readFileSync(file);
const manifest = { version, file: "trace-mcp.cjs", sha256: createHash("sha256").update(bytes).digest("hex"), bytes: statSync(file).size, minimumNode: 18 };
writeFileSync(join(out, "bridge.json"), `${JSON.stringify(manifest, null, 2)}\n`);
console.log(`bridge ${version}: ${manifest.bytes} bytes, sha256 ${manifest.sha256.slice(0, 16)}…`);
