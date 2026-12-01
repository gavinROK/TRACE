import { BadRequestException, ConflictException, GoneException, Inject, Injectable, NotFoundException } from "@nestjs/common";
import type { InfraApiClient } from "@prisma/client";
import { randomBytes } from "node:crypto";
import { PrismaService } from "../../prisma/prisma.service";
import { AuditLogService } from "../audit/audit-log.service";
import { CLIENT_TOKEN_PREFIX, hashClientToken } from "../auth/trace-access.guard";
import { isClientCapability, type ClientCapability } from "../authz/permissions";
import type { Principal } from "../authz/principal";
import { BridgeArtifactService } from "./bridge-artifact.service";
import type { CreateMcpConnectionDto } from "./dto/mcp.dto";
import { judgeBridge, serverVersion, type BridgeVerdict } from "./versions";

/** What a setup code looks like, so one is recognizable — and is never mistaken for a token. */
export const SETUP_CODE_PREFIX = "tsc_";
export const SETUP_CODE_TTL_MS = 15 * 60 * 1000;
export const DEFAULT_LIFETIME_DAYS = 90;

const GONE = "This setup code is not valid. It may have been used, replaced, or have expired.";

export type ConnectionState = "waiting" | "never-connected" | "connected" | "expired" | "revoked";

export function connectionState(client: Pick<InfraApiClient, "revokedAt" | "expiresAt" | "enrolledAt" | "setupCodeExpiresAt" | "kind">, now = new Date()): ConnectionState {
  if (client.revokedAt) return "revoked";
  if (client.kind === "mcp" && !client.enrolledAt) return client.setupCodeExpiresAt && client.setupCodeExpiresAt > now ? "waiting" : "never-connected";
  if (client.expiresAt && client.expiresAt <= now) return "expired";
  return "connected";
}

export interface SetupCode {
  /** Shown once, to the person who asked for it. Works once, for a few minutes. */
  setupCode: string;
  setupCodeExpiresAt: Date;
}

export interface Enrollment {
  token: string;
  connection: { id: string; name: string; organization: string; environments: { id: string; name: string }[]; capabilities: ClientCapability[]; expiresAt: Date | null };
  server: { version: string };
  bridge: BridgeVerdict;
}

/**
 * Connections: how an MCP client comes to hold access to TRACE.
 *
 * A connection is an API client (ADR 0013) — a name, the environments
 * it may reach, what it may do there, an expiry — set up differently.
 * No token is ever shown to a person. A person who administers the
 * organization asks for a connection and gets a *setup code*: single
 * use, good for fifteen minutes, stored only as a hash. The program on
 * the other end exchanges it for the token, which goes from here
 * straight to that program.
 *
 * Reconnecting (a new setup code for the same connection) replaces the
 * token when the new code is exchanged — that is rotation. Until then
 * the old one keeps working; to stop it at once, revoke the connection.
 */
@Injectable()
export class McpConnectionsService {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(AuditLogService) private readonly auditLog: AuditLogService,
    @Inject(BridgeArtifactService) private readonly artifact: BridgeArtifactService,
  ) {}

  async create(organizationId: string, actor: string, dto: CreateMcpConnectionDto) {
    // Read only unless more is asked for, by name.
    const capabilities = [...new Set(dto.capabilities ?? ["read"])].filter(isClientCapability);
    if (capabilities.length === 0) throw new BadRequestException("Choose at least one thing it may do.");
    const environmentIds = [...new Set(dto.environmentIds)];
    const owned = await this.prisma.infraEnvironment.count({ where: { id: { in: environmentIds }, organizationId } });
    if (owned !== environmentIds.length) throw new BadRequestException("Every environment must belong to this organization.");

    const code = this.newCode();
    const client = await this.prisma.infraApiClient.create({
      data: {
        organizationId,
        name: dto.name.trim(),
        kind: "mcp",
        clientType: dto.clientType,
        environmentIds,
        capabilities,
        lifetimeDays: dto.expiresInDays ?? DEFAULT_LIFETIME_DAYS,
        createdBy: actor,
        // No token exists yet. This is the hash of bytes nobody was given, so nothing matches it.
        tokenHash: hashClientToken(randomBytes(32).toString("base64url")),
        tokenPrefix: "",
        setupCodeHash: hashClientToken(code.setupCode),
        setupCodeExpiresAt: code.setupCodeExpiresAt,
      },
    });
    await this.auditLog.record({ organizationId, actor, action: "mcp.connection.create", targetType: "InfraApiClient", targetId: client.id, outcome: "success", detail: { name: client.name, clientType: dto.clientType, environmentIds, capabilities, lifetimeDays: client.lifetimeDays } });
    return { connection: this.view(client), ...code };
  }

  /** A new setup code for a connection that exists: to connect it again, or to replace its token. */
  async reissue(organizationId: string, actor: string, clientId: string): Promise<SetupCode & { connection: ReturnType<McpConnectionsService["view"]> }> {
    const client = await this.prisma.infraApiClient.findFirst({ where: { id: clientId, organizationId, kind: "mcp" } });
    if (!client) throw new NotFoundException("Connection not found");
    if (client.revokedAt) throw new BadRequestException("This connection was revoked. Make a new one.");
    const code = this.newCode();
    const updated = await this.prisma.infraApiClient.update({ where: { id: client.id }, data: { setupCodeHash: hashClientToken(code.setupCode), setupCodeExpiresAt: code.setupCodeExpiresAt } });
    await this.auditLog.record({ organizationId, actor, action: "mcp.connection.setup-code", targetType: "InfraApiClient", targetId: client.id, outcome: "success", detail: { name: client.name, replacesToken: Boolean(client.enrolledAt) } });
    return { connection: this.view(updated), ...code };
  }

  /**
   * Removes a connection that is no longer in use — revoked, expired, or never connected — from the list.
   *
   * One that still works is refused. Taking access away is "revoke": a decision, with its own record, that
   * the client is told about in so many words. Deleting is tidying up afterwards; if it could also end a
   * working connection, the client would simply stop being recognized and nobody would have decided that.
   * What the connection did stays in the record, which names it; so does the fact that it was deleted.
   */
  async remove(organizationId: string, actor: string, clientId: string): Promise<void> {
    const client = await this.prisma.infraApiClient.findFirst({ where: { id: clientId, organizationId, kind: "mcp" } });
    if (!client) throw new NotFoundException("Connection not found");
    const now = new Date();
    const state = connectionState(client, now);
    // Decided and done in one statement: a connection that starts working in between is not deleted.
    const removed = await this.prisma.infraApiClient.deleteMany({
      where: { id: client.id, organizationId, kind: "mcp", OR: [{ revokedAt: { not: null } }, { enrolledAt: null }, { expiresAt: { lte: now } }] },
    });
    if (removed.count === 0) throw new ConflictException("This connection still works. Revoke it first, then delete it.");
    await this.auditLog.record({
      organizationId,
      actor,
      action: "mcp.connection.delete",
      targetType: "InfraApiClient",
      targetId: client.id,
      outcome: "success",
      detail: { name: client.name, state, clientType: client.clientType, environmentIds: client.environmentIds, capabilities: client.capabilities, createdBy: client.createdBy, lastSeenAt: client.lastSeenAt },
    });
  }

  /**
   * Exchanges a setup code for the connection's token. Nobody is signed
   * in here: holding the code is the whole of the authority, which is
   * why it works once, briefly, and says the same thing whether it was
   * never issued, already used, replaced or expired.
   */
  async enroll(code: string, bridgeVersion?: string): Promise<Enrollment> {
    if (!code.startsWith(SETUP_CODE_PREFIX)) throw new GoneException(GONE);
    const setupCodeHash = hashClientToken(code);
    const now = new Date();
    const client = await this.prisma.infraApiClient.findUnique({ where: { setupCodeHash }, include: { organization: { select: { name: true } } } });
    if (!client || client.revokedAt || !client.setupCodeExpiresAt || client.setupCodeExpiresAt <= now) throw new GoneException(GONE);

    const token = `${CLIENT_TOKEN_PREFIX}${randomBytes(32).toString("base64url")}`;
    const expiresAt = client.lifetimeDays ? new Date(now.getTime() + client.lifetimeDays * 24 * 60 * 60 * 1000) : null;
    // Claimed in one statement: of two exchanges of the same code, one wins and the other gets nothing.
    const claimed = await this.prisma.infraApiClient.updateMany({
      where: { id: client.id, setupCodeHash, revokedAt: null },
      data: {
        setupCodeHash: null,
        setupCodeExpiresAt: null,
        tokenHash: hashClientToken(token),
        tokenPrefix: token.slice(0, CLIENT_TOKEN_PREFIX.length + 6),
        enrolledAt: now,
        expiresAt,
        lastSeenAt: now,
        lastSeenVersion: bridgeVersion?.slice(0, 40) ?? null,
      },
    });
    if (claimed.count !== 1) throw new GoneException(GONE);

    const environments = await this.prisma.infraEnvironment.findMany({ where: { id: { in: client.environmentIds }, organizationId: client.organizationId }, select: { id: true, name: true }, orderBy: { name: "asc" } });
    await this.auditLog.record({
      organizationId: client.organizationId,
      actor: `client:${client.id}`,
      action: client.enrolledAt ? "mcp.connection.rotate" : "mcp.connection.enroll",
      targetType: "InfraApiClient",
      targetId: client.id,
      outcome: "success",
      detail: { name: client.name, bridgeVersion: bridgeVersion ?? null, expiresAt },
    });
    return {
      token,
      connection: { id: client.id, name: client.name, organization: client.organization.name, environments, capabilities: client.capabilities.filter(isClientCapability), expiresAt },
      server: { version: serverVersion() },
      bridge: judgeBridge(bridgeVersion, this.artifact.manifest()?.version ?? null),
    };
  }

  /**
   * What a caller holding a token is told about itself: who TRACE says
   * it is, what it may reach, and whether its bridge goes with this
   * server. This is the authenticated connection test — it answers only
   * for a token TRACE accepts, and contains nothing secret.
   */
  async handshake(principal: Principal, bridgeVersion?: string) {
    const bridge = judgeBridge(bridgeVersion, this.artifact.manifest()?.version ?? null);
    const server = { version: serverVersion() };
    if (principal.kind === "client") {
      const client = await this.prisma.infraApiClient.findUnique({ where: { id: principal.clientId }, include: { organization: { select: { name: true } } } });
      if (!client) throw new NotFoundException("Connection not found");
      const environments = await this.prisma.infraEnvironment.findMany({ where: { id: { in: client.environmentIds }, organizationId: client.organizationId }, select: { id: true, name: true }, orderBy: { name: "asc" } });
      await this.prisma.infraApiClient.update({ where: { id: client.id }, data: { lastSeenAt: new Date(), lastSeenVersion: bridge.reported?.slice(0, 40) ?? client.lastSeenVersion } });
      const capabilities = client.capabilities.filter(isClientCapability);
      return {
        identity: { kind: "client" as const, id: client.id, name: client.name, organization: client.organization.name },
        scope: { environments, capabilities, readOnly: !capabilities.includes("propose"), expiresAt: client.expiresAt },
        server,
        bridge,
      };
    }
    if (principal.kind === "shared-token") {
      return {
        identity: { kind: "shared-token" as const, name: "the shared service token" },
        scope: { environments: "all" as const, capabilities: ["read", "history", "probe", "propose"], readOnly: process.env.TRACE_MCP_READ_ONLY === "true", expiresAt: null },
        server,
        bridge,
        notice: "This is the installation's shared token: it reaches every environment, belongs to nobody, and never expires. Prefer a connection of its own (Settings → Integrations).",
      };
    }
    return { identity: { kind: principal.kind }, server, bridge };
  }

  view(client: InfraApiClient) {
    return {
      id: client.id,
      name: client.name,
      kind: client.kind,
      clientType: client.clientType,
      environmentIds: client.environmentIds,
      capabilities: client.capabilities.filter(isClientCapability),
      createdAt: client.createdAt,
      createdBy: client.createdBy,
      expiresAt: client.expiresAt,
      lifetimeDays: client.lifetimeDays,
      connectedAt: client.enrolledAt,
      lastSeenAt: client.lastSeenAt,
      lastSeenVersion: client.lastSeenVersion,
      lastUsedAt: client.lastUsedAt,
      revokedAt: client.revokedAt,
      setupCodeExpiresAt: client.setupCodeExpiresAt,
      state: connectionState(client),
    };
  }

  async list(organizationId: string) {
    const clients = await this.prisma.infraApiClient.findMany({ where: { organizationId, kind: "mcp" }, orderBy: { createdAt: "desc" } });
    return clients.map((client) => this.view(client));
  }

  private newCode(): SetupCode {
    return { setupCode: `${SETUP_CODE_PREFIX}${randomBytes(32).toString("base64url")}`, setupCodeExpiresAt: new Date(Date.now() + SETUP_CODE_TTL_MS) };
  }
}
