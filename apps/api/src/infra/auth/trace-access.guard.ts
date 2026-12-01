import { CanActivate, ExecutionContext, ForbiddenException, Inject, Injectable, UnauthorizedException } from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import { createHash, timingSafeEqual } from "node:crypto";
import type { Request } from "express";
import { PrismaService } from "../../prisma/prisma.service";
import { AuthorizationService, clientPrincipal, isUsable } from "../authz/authorization.service";
import type { OrganizationLevel, Permission } from "../authz/permissions";
import { SHARED_TOKEN_ACTOR, isProgram, type Principal } from "../authz/principal";
import { REQUIRES, REQUIRES_INSTALLATION_ADMIN, REQUIRES_ORGANIZATION, SIGNED_IN_ONLY } from "../authz/requires.decorator";
import { AGENT_ROUTE, type AgentRouteKind } from "./agent-route.decorator";
import { parseCookieHeader } from "./cookie.util";
import { TraceAuthService } from "./trace-auth.service";

/**
 * Why a caller was not recognized, as a code a program can act on. The
 * status is 401 in every case; the code lets a connection check say
 * "revoked" or "expired" rather than only "refused".
 */
export type UnauthenticatedCode = "AUTH_REQUIRED" | "TOKEN_NOT_RECOGNIZED" | "TOKEN_REVOKED" | "TOKEN_EXPIRED";

function unauthenticated(code: UnauthenticatedCode, message: string): UnauthorizedException {
  return new UnauthorizedException({ statusCode: 401, code, message });
}

/**
 * The shared service token, if this installation uses one.
 *
 * It reaches every environment, belongs to nobody, and never expires —
 * which is why connections (each with its own token) replace it. It is
 * still honoured where it is configured, so that nothing set up before
 * connections existed stops working; `TRACE_MCP_SHARED_TOKEN=off` turns
 * it off, and a new container install starts with it off.
 */
export function sharedTokenInUse(): string | undefined {
  if (process.env.TRACE_MCP_SHARED_TOKEN?.trim().toLowerCase() === "off") return undefined;
  return process.env.TRACE_MCP_SERVICE_TOKEN || undefined;
}

export const SESSION_COOKIE_NAME = "trace_session";
/** What an API client's token looks like, so one is recognizable in a log line or a leak scan. */
export const CLIENT_TOKEN_PREFIX = "trace_";
const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
/** A client's "last used" is refreshed at most this often — not on every request. */
const LAST_USED_RESOLUTION_MS = 60_000;

export interface InfraAuthenticatedRequest extends Request {
  /** Who is asking, as recorded in every audit entry and command run:
   * "user:<id>" for a person's browser session, "client:<id>" for a
   * program with its own token, "claude-mcp" for the shared token. */
  actor: string;
  /** The same, as a value authorization can reason about. */
  principal: Principal;
}

/**
 * Every /infra route goes through this guard. It does two things, in
 * order, and a request gets nowhere without both.
 *
 * 1. Who is this? One of:
 *    - a person: a valid `trace_session` cookie;
 *    - a program with its own token: `Authorization: Bearer trace_…`,
 *      an API client created for particular environments and
 *      capabilities;
 *    - the shared token: `Authorization: Bearer <TRACE_MCP_SERVICE_TOKEN>`.
 *    Anything else is refused. There is no "trust what the caller
 *    claims" path.
 *
 * 2. May they do this, here? The route's path says where:
 *    - `…/environments/:environmentId/…` → the caller needs access to
 *      that environment and the permission the route asks for
 *      (`@Requires`). A route that does not say asks for
 *      `environment.read` to read and `environment.manage` — an admin —
 *      to change anything: closed by default.
 *    - `…/organizations/:organizationId/…` → the caller's standing in
 *      that organization (`@RequiresOrganization`); by default,
 *      membership to read and admin to change.
 *    - neither → the route must say who it is for
 *      (`@SignedInOnly`, `@RequiresInstallationAdmin`); a
 *      state-changing route that says nothing is refused.
 *
 * A program is not an operator. It may read what its capabilities
 * allow, and it may call the few state-changing routes marked
 * `@AgentRoute` — each of which either only looks, or turns the request
 * into a proposal a person must approve. Everything else that changes
 * state is refused for it here, before any controller runs.
 *
 * `TRACE_MCP_READ_ONLY=true` additionally restricts every program
 * (never a person) to safe HTTP methods.
 */
@Injectable()
export class TraceAccessGuard implements CanActivate {
  constructor(
    @Inject(TraceAuthService) private readonly authService: TraceAuthService,
    @Inject(Reflector) private readonly reflector: Reflector,
    @Inject(AuthorizationService) private readonly authz: AuthorizationService,
    @Inject(PrismaService) private readonly prisma: PrismaService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<InfraAuthenticatedRequest>();
    const principal = await this.authenticate(request);
    request.principal = principal;
    request.actor = principal.actor;

    const targets = [context.getHandler(), context.getClass()];
    const safe = SAFE_METHODS.has(request.method);
    const agentKind = this.reflector.get<AgentRouteKind | undefined>(AGENT_ROUTE, context.getHandler());

    if (isProgram(principal) && !safe) {
      if (process.env.TRACE_MCP_READ_ONLY === "true") {
        throw new ForbiddenException(
          `TRACE_MCP_READ_ONLY is enabled — an AI or MCP client cannot make a ${request.method} request right now. Unset TRACE_MCP_READ_ONLY once you want it to propose commands and actions through TRACE.`,
        );
      }
      if (!agentKind) throw new ForbiddenException("This operation is not available to an AI or MCP client. It has to be done by a person signed in to TRACE.");
    }

    const params = (request.params ?? {}) as Record<string, string | undefined>;
    if (params.environmentId) {
      const permission = this.reflector.getAllAndOverride<Permission | undefined>(REQUIRES, targets) ?? (safe ? "environment.read" : "environment.manage");
      await this.authz.assertEnvironment(principal, params.environmentId, permission, { safe, agentKind });
      return true;
    }
    if (params.organizationId) {
      const level = this.reflector.getAllAndOverride<OrganizationLevel | undefined>(REQUIRES_ORGANIZATION, targets) ?? (safe ? "member" : "admin");
      await this.authz.assertOrganization(principal, params.organizationId, level);
      return true;
    }
    if (this.reflector.getAllAndOverride<boolean | undefined>(REQUIRES_INSTALLATION_ADMIN, targets)) {
      await this.authz.assertInstallationAdmin(principal);
      return true;
    }
    if (safe || this.reflector.getAllAndOverride<boolean | undefined>(SIGNED_IN_ONLY, targets)) return true;
    // Changes something, names no environment or organization, and does not say who it is for.
    throw new ForbiddenException("This operation is not open to this account.");
  }

  private async authenticate(request: Request): Promise<Principal> {
    const bearer = extractBearerToken(request.headers.authorization);
    if (bearer) {
      const sharedToken = sharedTokenInUse();
      if (sharedToken && secretsMatch(bearer, sharedToken)) return { kind: "shared-token", actor: SHARED_TOKEN_ACTOR };
      if (bearer.startsWith(CLIENT_TOKEN_PREFIX)) {
        const client = await this.prisma.infraApiClient.findUnique({ where: { tokenHash: hashClientToken(bearer) } });
        if (client) {
          // Told only to whoever holds this exact token: it says nothing about any other.
          if (client.revokedAt) throw unauthenticated("TOKEN_REVOKED", "This access was revoked in TRACE.");
          if (!isUsable(client)) throw unauthenticated("TOKEN_EXPIRED", "This access has expired.");
          this.touch(client.id, client.lastUsedAt);
          return clientPrincipal(client);
        }
      }
      // A bearer token that is not valid is refused outright: it never falls through to a cookie.
      throw unauthenticated("TOKEN_NOT_RECOGNIZED", "TRACE does not recognize this access token.");
    }

    const sessionToken = parseCookieHeader(request.headers.cookie)[SESSION_COOKIE_NAME];
    if (sessionToken) {
      const user = await this.authService.validateSessionToken(sessionToken);
      if (user) return { kind: "user", actor: `user:${user.id}`, userId: user.id };
    }
    throw unauthenticated("AUTH_REQUIRED", "Not authenticated");
  }

  /** Notes that a client was used, without making every request wait on a write. */
  private touch(clientId: string, lastUsedAt: Date | null): void {
    const now = Date.now();
    if (lastUsedAt && now - lastUsedAt.getTime() < LAST_USED_RESOLUTION_MS) return;
    void this.prisma.infraApiClient.update({ where: { id: clientId }, data: { lastUsedAt: new Date(now) } }).catch(() => undefined);
  }
}

export function hashClientToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

/** Compares a presented secret with the expected one in constant time
 * — digests first, so the comparison never depends on (or throws over)
 * their lengths. Same idea as verify-github-webhook-signature.ts. */
function secretsMatch(presented: string, expected: string): boolean {
  const digest = (value: string) => createHash("sha256").update(value, "utf8").digest();
  return timingSafeEqual(digest(presented), digest(expected));
}

function extractBearerToken(header: string | undefined): string | undefined {
  if (!header) return undefined;
  const [scheme, token] = header.split(" ");
  return scheme === "Bearer" && token ? token : undefined;
}
