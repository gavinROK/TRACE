import { Module } from "@nestjs/common";
import { ThrottlerModule } from "@nestjs/throttler";
import { PrismaModule } from "../../prisma/prisma.module";
import { AuthzModule } from "../authz/authz.module";
import { TraceAccessGuard } from "./trace-access.guard";
import { TraceAuthController } from "./trace-auth.controller";
import { TraceAuthService } from "./trace-auth.service";
import { WebauthnService } from "./webauthn.service";

/**
 * Who someone is (sessions, security keys) and the guard that every
 * /infra route sits behind. The guard needs the authorization service
 * and the database wherever it is used, so both are re-exported: a
 * module that imports this one can put `TraceAccessGuard` on its
 * controllers and nothing more.
 */
@Module({
  imports: [PrismaModule, AuthzModule, ThrottlerModule.forRoot([{ ttl: 60_000, limit: 120 }])],
  controllers: [TraceAuthController],
  providers: [TraceAuthService, WebauthnService, TraceAccessGuard],
  exports: [TraceAuthService, TraceAccessGuard, AuthzModule, PrismaModule],
})
export class TraceAuthModule {}
