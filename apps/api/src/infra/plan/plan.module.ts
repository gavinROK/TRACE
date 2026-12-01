import { Module } from "@nestjs/common";
import { APP_INTERCEPTOR } from "@nestjs/core";
import { PrismaModule } from "../../prisma/prisma.module";
import { TraceAuthModule } from "../auth/trace-auth.module";
import { PlanController } from "./plan.controller";
import { PlanLimitInterceptor } from "./plan-limit.interceptor";
import { PlanService } from "./plan.service";

@Module({
  imports: [PrismaModule, TraceAuthModule],
  controllers: [PlanController],
  providers: [PlanService, { provide: APP_INTERCEPTOR, useClass: PlanLimitInterceptor }],
  exports: [PlanService],
})
export class PlanModule {}
