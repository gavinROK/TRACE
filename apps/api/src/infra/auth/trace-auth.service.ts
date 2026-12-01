import { createHash, randomBytes } from "node:crypto";
import { ConflictException, HttpException, HttpStatus, Inject, Injectable, UnauthorizedException } from "@nestjs/common";
import * as bcrypt from "bcryptjs";
import { PrismaService } from "../../prisma/prisma.service";
import { SignInLimiter } from "./sign-in-limiter";

const SESSION_TTL_MS = 12 * 60 * 60 * 1000; // 12 hours
const BCRYPT_ROUNDS = 12;
/** Compared against when no account matches, so that answering takes as long either way. */
const NO_ACCOUNT_HASH = bcrypt.hashSync("no account has this password", BCRYPT_ROUNDS);

export interface IssuedSession {
  token: string;
  expiresAt: Date;
}

/**
 * Accounts and sessions. Sessions are opaque random tokens; only their
 * sha256 hash is ever persisted. What an account may do is not decided
 * here — see authz/authorization.service.ts.
 */
@Injectable()
export class TraceAuthService {
  constructor(@Inject(PrismaService) private readonly prisma: PrismaService) {}

  private readonly limiter = new SignInLimiter();

  async hasAnyUser(): Promise<boolean> {
    const count = await this.prisma.traceUser.count();
    return count > 0;
  }

  /**
   * First-run setup: the first account, and the organization it owns.
   * Only callable while no account exists. It is not how a second person
   * is added — that is an invitation from an owner or admin
   * (OrganizationService), which the invited person accepts by choosing
   * their own password.
   */
  async bootstrap(email: string, password: string) {
    if (await this.hasAnyUser()) {
      throw new ConflictException("TRACE already has an account — sign in instead. To add another person, an owner or admin invites them.");
    }
    const passwordHash = await bcrypt.hash(password, BCRYPT_ROUNDS);
    return this.prisma.$transaction(async (tx) => {
      // Checked again inside the transaction: two first-run requests arriving together must not both win.
      if ((await tx.traceUser.count()) > 0) throw new ConflictException("TRACE already has an account — sign in instead.");
      const user = await tx.traceUser.create({ data: { email: normalizeEmail(email), passwordHash } });
      // An install that was upgraded before anyone signed up already has an organization holding its
      // environments, with nobody in it. The first account owns that — not a second, empty one.
      const unowned = await tx.organization.findMany({ where: { infraEnvironments: { some: {} }, members: { none: {} } }, select: { id: true } });
      if (unowned.length > 0) {
        for (const organization of unowned) await tx.organizationMember.create({ data: { organizationId: organization.id, userId: user.id, role: "OWNER" } });
        return user;
      }
      let slug = "home";
      for (let attempt = 2; await tx.organization.findUnique({ where: { slug }, select: { id: true } }); attempt++) slug = `home-${attempt}`;
      const organization = await tx.organization.create({ data: { name: "Home", slug } });
      await tx.organizationMember.create({ data: { organizationId: organization.id, userId: user.id, role: "OWNER" } });
      return user;
    });
  }

  /** Creates an account for someone who accepted an invitation. The caller has verified the invitation. */
  async createAccount(email: string, password: string, tx: Pick<PrismaService, "traceUser"> = this.prisma) {
    const passwordHash = await bcrypt.hash(password, BCRYPT_ROUNDS);
    return tx.traceUser.create({ data: { email: normalizeEmail(email), passwordHash } });
  }

  async login(email: string, password: string): Promise<IssuedSession> {
    const retryAfter = this.limiter.retryAfterSeconds(email);
    if (retryAfter > 0) {
      const minutes = Math.ceil(retryAfter / 60);
      throw new HttpException(`Too many failed sign-in attempts for this address. Try again in ${minutes} minute${minutes === 1 ? "" : "s"}, or sign in with a security key.`, HttpStatus.TOO_MANY_REQUESTS);
    }
    const user = await this.prisma.traceUser.findUnique({ where: { email: normalizeEmail(email) } });
    // Always one comparison, account or not: the time taken says nothing about which addresses exist.
    const matches = await bcrypt.compare(password, user?.passwordHash ?? NO_ACCOUNT_HASH);
    if (!user?.passwordHash || !matches) {
      this.limiter.recordFailure(email);
      throw new UnauthorizedException("Invalid email or password");
    }
    this.limiter.recordSuccess(email);
    return this.issueSession(user.id);
  }

  /**
   * A signed-in person changes their own password. The current one is
   * asked for again — a session left open on a shared machine is not
   * enough to take the account — and every other session of theirs is
   * ended, so a password changed because it leaked also ends whoever
   * was using it.
   */
  async changePassword(userId: string, currentPassword: string, newPassword: string, keepSessionToken?: string): Promise<void> {
    const user = await this.prisma.traceUser.findUnique({ where: { id: userId } });
    if (!user) throw new UnauthorizedException("Not authenticated");
    const retryAfter = this.limiter.retryAfterSeconds(user.email);
    if (retryAfter > 0) throw new HttpException("Too many wrong passwords. Try again in a few minutes.", HttpStatus.TOO_MANY_REQUESTS);
    if (!(await bcrypt.compare(currentPassword, user.passwordHash ?? NO_ACCOUNT_HASH)) || !user.passwordHash) {
      this.limiter.recordFailure(user.email);
      throw new UnauthorizedException("The current password is not right.");
    }
    if (currentPassword === newPassword) throw new ConflictException("The new password is the same as the current one.");
    const passwordHash = await bcrypt.hash(newPassword, BCRYPT_ROUNDS);
    await this.prisma.$transaction([
      this.prisma.traceUser.update({ where: { id: userId }, data: { passwordHash } }),
      this.prisma.traceSession.deleteMany({ where: { userId, ...(keepSessionToken ? { NOT: { tokenHash: this.hashToken(keepSessionToken) } } : {}) } }),
    ]);
  }

  async issueSession(userId: string): Promise<IssuedSession> {
    const token = randomBytes(32).toString("base64url");
    const expiresAt = new Date(Date.now() + SESSION_TTL_MS);
    await this.prisma.traceSession.create({
      data: { userId, tokenHash: this.hashToken(token), expiresAt },
    });
    return { token, expiresAt };
  }

  async validateSessionToken(token: string) {
    const session = await this.prisma.traceSession.findUnique({
      where: { tokenHash: this.hashToken(token) },
      include: { user: true },
    });
    if (!session || session.expiresAt < new Date()) {
      return undefined;
    }
    return session.user;
  }

  async revokeSession(token: string): Promise<void> {
    await this.prisma.traceSession.deleteMany({ where: { tokenHash: this.hashToken(token) } });
  }

  private hashToken(token: string): string {
    return createHash("sha256").update(token).digest("hex");
  }
}

/** One spelling per address: an account is found whatever case it is typed in. */
export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}
