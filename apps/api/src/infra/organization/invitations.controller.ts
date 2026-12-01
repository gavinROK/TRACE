import { Body, Controller, HttpCode, Inject, Post, Res, UseGuards } from "@nestjs/common";
import { Throttle, ThrottlerGuard } from "@nestjs/throttler";
import type { Response } from "express";
import { setSessionCookie } from "../auth/session-cookie";
import { SESSION_COOKIE_NAME } from "../auth/trace-access.guard";
import { TraceAuthService } from "../auth/trace-auth.service";
import { AcceptInviteDto, InviteTokenDto } from "./dto/organization.dto";
import { OrganizationService } from "./organization.service";

/**
 * Opening an invitation. Public by nature — the person has no account
 * yet — so the link's token is the whole authorization: 256 random
 * bits, stored only as a hash, valid once and for seven days. Requests
 * are rate-limited, and an invalid token gets one answer whatever is
 * wrong with it.
 *
 * The token travels in the request body, never in an address. The link
 * a person is given carries it after a "#", which a browser does not
 * send to any server — so it is not written to an access log, here or
 * at a proxy in front.
 */
@UseGuards(ThrottlerGuard)
@Throttle({ default: { limit: 20, ttl: 60_000 } })
@Controller("infra/auth/invites")
export class InvitationsController {
  constructor(
    @Inject(OrganizationService) private readonly organizations: OrganizationService,
    @Inject(TraceAuthService) private readonly auth: TraceAuthService,
  ) {}

  /** What the invitation is for, so the person can see it before choosing a password. */
  @Post("describe")
  @HttpCode(200)
  describe(@Body() dto: InviteTokenDto) {
    return this.organizations.describeInvite(dto.token);
  }

  @Post("accept")
  async accept(@Body() dto: AcceptInviteDto, @Res({ passthrough: true }) res: Response) {
    const account = await this.organizations.acceptInvite(dto.token, dto.password);
    const session = await this.auth.issueSession(account.userId);
    setSessionCookie(res, SESSION_COOKIE_NAME, session.token, session.expiresAt);
    return { email: account.email };
  }
}
