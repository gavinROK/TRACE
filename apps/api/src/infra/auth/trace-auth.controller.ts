import { Body, Controller, ForbiddenException, Get, Inject, Post, Req, Res, UseGuards } from "@nestjs/common";
import { Throttle, ThrottlerGuard } from "@nestjs/throttler";
import type { Response } from "express";
import type { AuthenticationResponseJSON, RegistrationResponseJSON } from "@simplewebauthn/server";
import { PrismaService } from "../../prisma/prisma.service";
import { AuthorizationService } from "../authz/authorization.service";
import { SignedInOnly } from "../authz/requires.decorator";
import { ChangePasswordDto, EmailOnlyDto, EmailPasswordDto } from "./dto/credentials.dto";
import { parseCookieHeader } from "./cookie.util";
import { SESSION_COOKIE_OPTIONS, setSessionCookie } from "./session-cookie";
import { InfraAuthenticatedRequest, SESSION_COOKIE_NAME, TraceAccessGuard } from "./trace-access.guard";
import { TraceAuthService } from "./trace-auth.service";
import { WebauthnService } from "./webauthn.service";

/** Signing in is rate-limited as a whole, on top of the per-address limit in TraceAuthService:
 * each attempt costs a password hash, and this bounds how many can be made to happen. */
const SIGN_IN_LIMIT = { default: { limit: 30, ttl: 60_000 } };

@UseGuards(ThrottlerGuard)
@Controller("infra/auth")
export class TraceAuthController {
  constructor(
    @Inject(TraceAuthService) private readonly authService: TraceAuthService,
    @Inject(WebauthnService) private readonly webauthnService: WebauthnService,
    @Inject(AuthorizationService) private readonly authz: AuthorizationService,
    @Inject(PrismaService) private readonly prisma: PrismaService,
  ) {}

  @Get("status")
  async status() {
    return { needsSetup: !(await this.authService.hasAnyUser()) };
  }

  @Throttle(SIGN_IN_LIMIT)
  @Post("setup")
  async setup(@Body() dto: EmailPasswordDto, @Res({ passthrough: true }) res: Response) {
    const user = await this.authService.bootstrap(dto.email, dto.password);
    const session = await this.authService.issueSession(user.id);
    this.setSessionCookie(res, session.token, session.expiresAt);
    return { email: user.email };
  }

  @Throttle(SIGN_IN_LIMIT)
  @Post("login")
  async login(@Body() dto: EmailPasswordDto, @Res({ passthrough: true }) res: Response) {
    const session = await this.authService.login(dto.email, dto.password);
    this.setSessionCookie(res, session.token, session.expiresAt);
    return { ok: true };
  }

  @Post("logout")
  async logout(@Req() req: InfraAuthenticatedRequest, @Res({ passthrough: true }) res: Response) {
    const token = parseCookieHeader(req.headers.cookie)[SESSION_COOKIE_NAME];
    if (token) await this.authService.revokeSession(token);
    res.clearCookie(SESSION_COOKIE_NAME, SESSION_COOKIE_OPTIONS);
    return { ok: true };
  }

  /** Who is signed in, and the organizations they belong to. A program gets its own description instead. */
  @UseGuards(TraceAccessGuard)
  @Get("me")
  async me(@Req() req: InfraAuthenticatedRequest) {
    const principal = req.principal;
    if (principal.kind === "user") {
      const [user, organizations] = await Promise.all([this.prisma.traceUser.findUnique({ where: { id: principal.userId }, select: { email: true } }), this.authz.organizationsOf(principal.userId)]);
      return { actor: req.actor, kind: "user" as const, email: user?.email ?? null, organizations };
    }
    if (principal.kind === "client") {
      return { actor: req.actor, kind: "client" as const, name: principal.name, environmentIds: principal.environmentIds, capabilities: [...principal.capabilities] };
    }
    return { actor: req.actor, kind: principal.kind };
  }

  /** Changes the caller's own password. Their other sessions end; this one stays. */
  @UseGuards(TraceAccessGuard)
  @SignedInOnly()
  @Throttle(SIGN_IN_LIMIT)
  @Post("password")
  async changePassword(@Req() req: InfraAuthenticatedRequest, @Body() dto: ChangePasswordDto) {
    const userId = this.requireUserId(req);
    await this.authService.changePassword(userId, dto.currentPassword, dto.newPassword, parseCookieHeader(req.headers.cookie)[SESSION_COOKIE_NAME]);
    return { ok: true };
  }

  @UseGuards(TraceAccessGuard)
  @SignedInOnly()
  @Post("webauthn/registration-options")
  async registrationOptions(@Req() req: InfraAuthenticatedRequest) {
    const userId = this.requireUserId(req);
    return this.webauthnService.generateRegistrationOptionsForUser(userId);
  }

  @UseGuards(TraceAccessGuard)
  @SignedInOnly()
  @Post("webauthn/registration-verify")
  async registrationVerify(
    @Req() req: InfraAuthenticatedRequest,
    @Body() body: { response: RegistrationResponseJSON; deviceLabel?: string },
  ) {
    const userId = this.requireUserId(req);
    return this.webauthnService.verifyRegistration(userId, body.response, body.deviceLabel);
  }

  @Throttle(SIGN_IN_LIMIT)
  @Post("webauthn/authentication-options")
  async authenticationOptions(@Body() dto: EmailOnlyDto) {
    return this.webauthnService.generateAuthenticationOptionsForEmail(dto.email);
  }

  @Throttle(SIGN_IN_LIMIT)
  @Post("webauthn/authentication-verify")
  async authenticationVerify(
    @Body() body: { response: AuthenticationResponseJSON },
    @Res({ passthrough: true }) res: Response,
  ) {
    const userId = await this.webauthnService.verifyAuthentication(body.response);
    const session = await this.authService.issueSession(userId);
    this.setSessionCookie(res, session.token, session.expiresAt);
    return { ok: true };
  }

  private requireUserId(req: InfraAuthenticatedRequest): string {
    if (!req.actor.startsWith("user:")) {
      throw new ForbiddenException("This is for a person signed in to TRACE, not for an AI or MCP client.");
    }
    return req.actor.slice("user:".length);
  }

  private setSessionCookie(res: Response, token: string, expiresAt: Date): void {
    setSessionCookie(res, SESSION_COOKIE_NAME, token, expiresAt);
  }
}
