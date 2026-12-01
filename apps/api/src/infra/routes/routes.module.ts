import { Module } from "@nestjs/common";
import { PrismaModule } from "../../prisma/prisma.module";
import { AuditModule } from "../audit/audit.module";
import { TraceAuthModule } from "../auth/trace-auth.module";
import { AccessRoutesController } from "./access-routes.controller";
import { AccessRoutesService } from "./access-routes.service";

/** Below credentials in the module graph (the credentials module
 * imports it), so it may depend only on storage, audit and auth. */
@Module({
  imports: [PrismaModule, AuditModule, TraceAuthModule],
  controllers: [AccessRoutesController],
  providers: [AccessRoutesService],
  exports: [AccessRoutesService],
})
export class RoutesModule {}
