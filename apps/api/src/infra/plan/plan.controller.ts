import { Controller, Get, Inject, UseGuards } from "@nestjs/common";
import { TraceAccessGuard } from "../auth/trace-access.guard";
import { PlanService } from "./plan.service";

/** Read-only: the plan this installation is on and what it is using. */
@UseGuards(TraceAccessGuard)
@Controller("infra/plan")
export class PlanController {
  constructor(@Inject(PlanService) private readonly plan: PlanService) {}

  @Get()
  status() {
    return this.plan.status();
  }
}
