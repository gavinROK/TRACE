import { Module } from "@nestjs/common";
import { PrismaModule } from "../../prisma/prisma.module";
import { AuditModule } from "../audit/audit.module";
import { DiagnosticsModule } from "../diagnostics/diagnostics.module";
import { DeviceIdentityService } from "./device-identity.service";
import { IdentificationProbes } from "./probes";

/** Device identity: evidence, classification, recognition. Deliberately
 * knows nothing about discovery scopes — whoever calls it has already
 * established that the address may be looked at. */
@Module({
  imports: [PrismaModule, AuditModule, DiagnosticsModule],
  providers: [DeviceIdentityService, IdentificationProbes],
  exports: [DeviceIdentityService, IdentificationProbes],
})
export class IdentityModule {}
