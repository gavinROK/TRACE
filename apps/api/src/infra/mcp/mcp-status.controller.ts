import { Controller, ForbiddenException, Get, Headers, Inject, Req, UseGuards } from "@nestjs/common";
import { InfraAuthenticatedRequest, TraceAccessGuard, sharedTokenInUse } from "../auth/trace-access.guard";
import { isMcpActor } from "../auth/mcp-actor";
import { BridgeArtifactService, type BridgeManifest } from "./bridge-artifact.service";
import { CONNECT_COMMANDS } from "./connect-commands";
import { McpConnectionsService, SETUP_CODE_TTL_MS } from "./mcp-connections.service";
import { MINIMUM_BRIDGE, serverVersion } from "./versions";

export interface McpStatus {
  /** Whether a shared service token is in use — never its value. */
  serviceTokenConfigured: boolean;
  /** Mirrors TRACE_MCP_READ_ONLY: every program restricted to reading. */
  readOnly: boolean;
  /**
   * This installation's API address as the outside world reaches it,
   * when the deployment states it (TRACE_PUBLIC_API_URL). Null when it
   * does not: the interface then uses the address it is itself using,
   * which is by definition one that works from outside.
   */
  publicApiUrl: string | null;
  /**
   * Whether this installation's certificate is signed by an authority of its own (the container deployment's
   * default), which an MCP client must be given. Null when the deployment does not say — the API run from
   * source. The interface must not hand out a command without that authority's certificate when this is true.
   */
  ownAuthority: boolean | null;
  server: { version: string };
  /** The bridge this server hands out. Null: none has been built here. */
  bridge: (BridgeManifest & { minimumSupported: string }) | null;
  /** The commands that connect a client; see connect-commands.ts. */
  commands: typeof CONNECT_COMMANDS;
  setupCodeTtlSeconds: number;
}

/**
 * What the interface needs to walk someone through connecting an MCP
 * client, and the check a connected client runs against itself.
 */
@UseGuards(TraceAccessGuard)
@Controller("infra/mcp")
export class McpStatusController {
  constructor(
    @Inject(BridgeArtifactService) private readonly artifact: BridgeArtifactService,
    @Inject(McpConnectionsService) private readonly connections: McpConnectionsService,
  ) {}

  @Get("status")
  getStatus(@Req() req: InfraAuthenticatedRequest): McpStatus {
    if (isMcpActor(req.actor)) {
      throw new ForbiddenException("This status check is for the browser Settings page, not for the MCP client itself.");
    }
    const manifest = this.artifact.manifest();
    const publicApiUrl = process.env.TRACE_PUBLIC_API_URL?.trim().replace(/\/+$/, "") || null;
    return {
      serviceTokenConfigured: Boolean(sharedTokenInUse()),
      readOnly: process.env.TRACE_MCP_READ_ONLY === "true",
      publicApiUrl,
      ownAuthority: process.env.TRACE_TLS_MODE ? process.env.TRACE_TLS_MODE.trim() === "internal" : null,
      server: { version: serverVersion() },
      bridge: manifest ? { ...manifest, minimumSupported: MINIMUM_BRIDGE } : null,
      commands: CONNECT_COMMANDS,
      setupCodeTtlSeconds: Math.round(SETUP_CODE_TTL_MS / 1000),
    };
  }

  /**
   * The authenticated connection test. A caller presents its token and
   * is told who TRACE says it is, what it may reach, and whether its
   * bridge goes with this server. Reaching this at all proves the
   * address, the certificate and the token; the answer proves the rest.
   */
  @Get("handshake")
  handshake(@Req() req: InfraAuthenticatedRequest, @Headers("x-trace-bridge-version") bridgeVersion?: string) {
    return this.connections.handshake(req.principal, bridgeVersion);
  }
}
