import type { ClientCapability } from "./infra-types";

export interface BridgeManifest {
  version: string;
  sha256: string;
  bytes: number;
  minimumNode: number;
  minimumSupported: string;
}

export interface McpStatus {
  /** A shared service token is in use (never its value). Predates connections. */
  serviceTokenConfigured: boolean;
  readOnly: boolean;
  /** Where the outside world reaches this API, when the deployment states it. */
  publicApiUrl: string | null;
  /** The installation signs its certificate with an authority of its own. Null: the deployment does not say. */
  ownAuthority?: boolean | null;
  server: { version: string };
  /** The bridge this server hands out. Null: none has been built on it. */
  bridge: BridgeManifest | null;
  /** The command that connects a client, with {URL} {CODE} {CLIENT} {CA} to fill in. */
  commands: { publicTls: string; localCa: string };
  setupCodeTtlSeconds: number;
}

export type McpClientType = "claude-desktop" | "claude-code" | "other";
export type McpConnectionState = "waiting" | "never-connected" | "connected" | "expired" | "revoked";

export interface McpConnection {
  id: string;
  name: string;
  kind: string;
  clientType: McpClientType | null;
  environmentIds: string[];
  capabilities: ClientCapability[];
  createdAt: string;
  createdBy: string;
  expiresAt: string | null;
  lifetimeDays: number | null;
  connectedAt: string | null;
  lastSeenAt: string | null;
  lastSeenVersion: string | null;
  lastUsedAt: string | null;
  revokedAt: string | null;
  setupCodeExpiresAt: string | null;
  state: McpConnectionState;
}

/** What making (or re-issuing) a connection answers with: a setup code, once — never a token. */
export interface McpSetup {
  connection: McpConnection;
  setupCode: string;
  setupCodeExpiresAt: string;
}
