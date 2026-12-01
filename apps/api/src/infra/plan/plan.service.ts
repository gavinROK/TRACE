import { HttpException, HttpStatus, Inject, Injectable } from "@nestjs/common";
import { PrismaService } from "../../prisma/prisma.service";

/**
 * What this installation is entitled to, and how much of it is in use.
 *
 * This is the seam subscriptions attach to. Today there is exactly one
 * plan — self-hosted, with no limits and nothing metered — because TRACE
 * run on your own hardware is the whole product, not a trial of it. A
 * paid plan becomes another entry here (with real limits) plus a source
 * of truth for which plan an installation or organization is on; neither
 * exists yet, and nothing below pretends otherwise.
 *
 * Kept deliberately small: a plan is a name and a set of limits, a limit
 * is a number or "none", and usage is counted from the database.
 *
 * A limit is enforced here, on the server, at the routes that create the
 * counted things (see `@Counts` and PlanLimitInterceptor) — never in the
 * interface. Two rules hold whatever plans exist later:
 *
 *  1. A plan can only refuse more of something. It grants nothing: what a
 *     person or a program may do is decided by roles and permissions
 *     (authz/), which never look at a plan.
 *  2. A plan is consulted after authorization has said yes, so being
 *     refused for a limit never tells an unauthorized caller anything.
 */
export type PlanLimitKey = "environments" | "devices" | "operators";

export interface Plan {
  id: string;
  name: string;
  /** null = no limit. */
  limits: Record<PlanLimitKey, number | null>;
}

const COUNTED: Record<PlanLimitKey, string> = { environments: "environments", devices: "devices", operators: "people" };

export const SELF_HOSTED_PLAN: Plan = {
  id: "self-hosted",
  name: "Self-hosted",
  limits: { environments: null, devices: null, operators: null },
};

export interface PlanStatus {
  /** How this installation is run. `self-hosted` is the only edition that exists. */
  edition: "self-hosted";
  plan: Plan;
  usage: Record<PlanLimitKey, number> & { credentials: number };
}

@Injectable()
export class PlanService {
  constructor(@Inject(PrismaService) private readonly prisma: PrismaService) {}

  current(): Plan {
    return SELF_HOSTED_PLAN;
  }

  /**
   * Refuses when creating one more of something would pass the plan's
   * limit. Where the plan sets no limit — every self-hosted installation —
   * this asks the database nothing and refuses nothing.
   *
   * 402, not 403: the caller is allowed to do this; the plan has no room
   * for it. The two must not be confused by whoever reads the answer.
   */
  async assertRoomFor(key: PlanLimitKey): Promise<void> {
    const limit = this.current().limits[key];
    if (limit === null) return;
    const used = await this.count(key);
    if (used < limit) return;
    throw new HttpException(
      { statusCode: HttpStatus.PAYMENT_REQUIRED, code: "PLAN_LIMIT", limit: key, message: `This installation's plan allows ${limit} ${COUNTED[key]}, and it already has ${used}.` },
      HttpStatus.PAYMENT_REQUIRED,
    );
  }

  private count(key: PlanLimitKey): Promise<number> {
    if (key === "environments") return this.prisma.infraEnvironment.count();
    if (key === "devices") return this.prisma.infraDevice.count();
    return this.prisma.traceUser.count();
  }

  async status(): Promise<PlanStatus> {
    const [environments, devices, operators, credentials] = await Promise.all([
      this.prisma.infraEnvironment.count(),
      this.prisma.infraDevice.count(),
      this.prisma.traceUser.count(),
      this.prisma.infraCredential.count(),
    ]);
    return { edition: "self-hosted", plan: this.current(), usage: { environments, devices, operators, credentials } };
  }
}
