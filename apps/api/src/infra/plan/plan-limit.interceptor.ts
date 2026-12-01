import { CallHandler, ExecutionContext, Inject, Injectable, NestInterceptor } from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import type { Observable } from "rxjs";
import { COUNTS_KEY } from "./counts.decorator";
import { PlanService, type PlanLimitKey } from "./plan.service";

/**
 * Asks the plan whether there is room before a route that creates a
 * counted thing runs.
 *
 * An interceptor, not a guard, on purpose: interceptors run after every
 * guard, so authentication and authorization have already decided. A
 * plan never gets to answer first, and never gets to say yes to anything
 * they refused.
 */
@Injectable()
export class PlanLimitInterceptor implements NestInterceptor {
  constructor(
    @Inject(Reflector) private readonly reflector: Reflector,
    @Inject(PlanService) private readonly plan: PlanService,
  ) {}

  async intercept(context: ExecutionContext, next: CallHandler): Promise<Observable<unknown>> {
    const counted = this.reflector.get<PlanLimitKey | undefined>(COUNTS_KEY, context.getHandler());
    if (counted) await this.plan.assertRoomFor(counted);
    return next.handle();
  }
}
