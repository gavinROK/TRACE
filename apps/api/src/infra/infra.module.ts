import { Module } from "@nestjs/common";
import { ActionsModule } from "./actions/actions.module";
import { AiModule } from "./ai/ai.module";
import { AuditModule } from "./audit/audit.module";
import { TraceAuthModule } from "./auth/trace-auth.module";
import { ConnectorsModule } from "./connectors/connectors.module";
import { ConsoleModule } from "./console/console.module";
import { CredentialsModule } from "./credentials/credentials.module";
import { InfraDevicesModule } from "./devices/devices.module";
import { DiagnosticsModule } from "./diagnostics/diagnostics.module";
import { DiscoveryModule } from "./discovery/discovery.module";
import { EnvironmentsModule } from "./environments/environments.module";
import { McpModule } from "./mcp/mcp.module";
import { MonitoringModule } from "./monitoring/monitoring.module";
import { DeviceOnboardingModule } from "./onboarding/device-onboarding.module";
import { TopologyModule } from "./topology/topology.module";
import { VenyaModule } from "./venya/venya.module";
import { OrganizationModule } from "./organization/organization.module";
import { PlanModule } from "./plan/plan.module";
import { SapModule } from "./sap/sap.module";

/**
 * The infrastructure control plane — everything added on top of
 * TRACE's original developer-intelligence product (organizations,
 * devices, github, security, telemetry — all untouched, still mounted
 * separately in app.module.ts). See docs/ARCHITECTURE.md.
 */
@Module({
  imports: [
    TraceAuthModule,
    AuditModule,
    ConnectorsModule,
    CredentialsModule,
    EnvironmentsModule,
    InfraDevicesModule,
    DiagnosticsModule,
    DiscoveryModule,
    ConsoleModule,
    ActionsModule,
    MonitoringModule,
    DeviceOnboardingModule,
    TopologyModule,
    VenyaModule,
    SapModule,
    PlanModule,
    OrganizationModule,
    AiModule,
    McpModule,
  ],
})
export class InfraModule {}
