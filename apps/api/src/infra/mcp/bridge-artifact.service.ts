import { Injectable, ServiceUnavailableException } from "@nestjs/common";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

export interface BridgeManifest {
  version: string;
  sha256: string;
  bytes: number;
  minimumNode: number;
}

interface Loaded {
  manifest: BridgeManifest;
  bridge: Buffer;
  installer: Buffer;
  mtimeMs: number;
}

/**
 * The bridge and installer this server hands to MCP clients.
 *
 * Served by the installation itself, so what a client runs is the build
 * that goes with this API — not whatever happens to be on someone's disk
 * or in a registry. Built by `npm run bundle --workspace
 * packages/mcp-server`; the container image builds it once.
 */
@Injectable()
export class BridgeArtifactService {
  private loaded: Loaded | null = null;

  private directory(): string {
    const configured = process.env.TRACE_MCP_BRIDGE_DIR?.trim();
    // From apps/api (where the API runs, from source and in the image alike) to the bridge's build output.
    return configured ? resolve(configured) : resolve(process.cwd(), "..", "..", "packages", "mcp-server", "dist", "bundle");
  }

  /** Null when no bridge has been built on this server. */
  manifest(): BridgeManifest | null {
    return this.load()?.manifest ?? null;
  }

  bridge(): { manifest: BridgeManifest; body: Buffer } {
    const loaded = this.require();
    return { manifest: loaded.manifest, body: loaded.bridge };
  }

  installer(): Buffer {
    return this.require().installer;
  }

  private require(): Loaded {
    const loaded = this.load();
    if (!loaded) {
      throw new ServiceUnavailableException("This server has no MCP bridge to hand out: it has not been built. On the server, run: npm run bundle --workspace packages/mcp-server");
    }
    return loaded;
  }

  private load(): Loaded | null {
    const directory = this.directory();
    const file = join(directory, "trace-mcp.cjs");
    const installer = join(directory, "install.sh");
    const manifestFile = join(directory, "bridge.json");
    if (!existsSync(file) || !existsSync(installer) || !existsSync(manifestFile)) return null;
    const mtimeMs = statSync(file).mtimeMs;
    if (this.loaded && this.loaded.mtimeMs === mtimeMs) return this.loaded;
    const bridge = readFileSync(file);
    const stated = JSON.parse(readFileSync(manifestFile, "utf8")) as Partial<BridgeManifest>;
    // The digest is computed from the bytes that will be sent, not taken on the manifest's word.
    const manifest: BridgeManifest = { version: String(stated.version ?? "unknown"), sha256: createHash("sha256").update(bridge).digest("hex"), bytes: bridge.length, minimumNode: Number(stated.minimumNode ?? 18) };
    this.loaded = { manifest, bridge, installer: readFileSync(installer), mtimeMs };
    return this.loaded;
  }
}
