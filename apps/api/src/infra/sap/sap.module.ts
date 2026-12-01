import { Module } from "@nestjs/common";
import { PrismaModule } from "../../prisma/prisma.module";
import { AuditModule } from "../audit/audit.module";
import { TraceAuthModule } from "../auth/trace-auth.module";
import { ConnectorsModule } from "../connectors/connectors.module";
import { CredentialsModule } from "../credentials/credentials.module";
import { InfraDevicesModule } from "../devices/devices.module";
import { DiscoveryModule } from "../discovery/discovery.module";
import { IdentityModule } from "../identity/identity.module";
import { MonitoringModule } from "../monitoring/monitoring.module";
import { RoutesModule } from "../routes/routes.module";
import { SapController } from "./sap.controller";
import { SapService } from "./sap.service";

@Module({
  imports: [PrismaModule, AuditModule, TraceAuthModule, ConnectorsModule, CredentialsModule, InfraDevicesModule, DiscoveryModule, MonitoringModule, RoutesModule, IdentityModule],
  controllers: [SapController],
  providers: [SapService],
  exports: [SapService],
})
export class SapModule {}
