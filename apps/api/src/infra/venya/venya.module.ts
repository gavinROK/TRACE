import { Module } from "@nestjs/common";
import { PrismaModule } from "../../prisma/prisma.module";
import { AuditModule } from "../audit/audit.module";
import { TraceAuthModule } from "../auth/trace-auth.module";
import { ConnectorsModule } from "../connectors/connectors.module";
import { CredentialsModule } from "../credentials/credentials.module";
import { InfraDevicesModule } from "../devices/devices.module";
import { MonitoringModule } from "../monitoring/monitoring.module";
import { VenyaLocalSessionReader } from "./venya-local-session";
import { VenyaController } from "./venya.controller";
import { VenyaService } from "./venya.service";

@Module({
  imports: [PrismaModule, AuditModule, TraceAuthModule, ConnectorsModule, CredentialsModule, InfraDevicesModule, MonitoringModule],
  controllers: [VenyaController],
  providers: [VenyaService, VenyaLocalSessionReader],
  exports: [VenyaService],
})
export class VenyaModule {}
