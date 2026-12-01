import { Module } from "@nestjs/common";
import { ThrottlerModule } from "@nestjs/throttler";
import { AuditModule } from "../audit/audit.module";
import { TraceAuthModule } from "../auth/trace-auth.module";
import { EnvironmentAccessController } from "./environment-access.controller";
import { InvitationsController } from "./invitations.controller";
import { OrganizationController } from "./organization.controller";
import { OrganizationService } from "./organization.service";

@Module({
  imports: [TraceAuthModule, AuditModule, ThrottlerModule.forRoot([{ ttl: 60_000, limit: 60 }])],
  controllers: [OrganizationController, EnvironmentAccessController, InvitationsController],
  providers: [OrganizationService],
  exports: [OrganizationService],
})
export class OrganizationModule {}
