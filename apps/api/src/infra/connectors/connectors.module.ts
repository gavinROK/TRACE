import { Module } from "@nestjs/common";
import { APP_FILTER } from "@nestjs/core";
import { CredentialsModule } from "../credentials/credentials.module";
import { ConnectorRegistryService } from "./connector-registry.service";
import { ProxmoxConnector } from "./proxmox/proxmox-connector";
import { SnmpConnector } from "./snmp/snmp-connector";
import { SshConnector } from "./ssh/ssh-connector";
import { VenyaConnector } from "./venya/venya-connector";
import { VenyaExceptionFilter } from "./venya/venya-exception.filter";
import { VenyaSessionRegistry } from "./venya/venya-session.registry";

@Module({
  // CredentialsModule: the venya session registry persists rotated
  // session tokens through CredentialsService (the only component
  // allowed to write credential rows). No cycle — CredentialsModule
  // does not depend on connectors.
  imports: [CredentialsModule],
  providers: [
    SshConnector,
    ProxmoxConnector,
    SnmpConnector,
    VenyaSessionRegistry,
    VenyaConnector,
    ConnectorRegistryService,
    // App-wide: a venya failure can surface from any route that reaches
    // a venya device (console, diagnostics, health, the venya routes).
    { provide: APP_FILTER, useClass: VenyaExceptionFilter },
  ],
  exports: [ConnectorRegistryService, VenyaSessionRegistry],
})
export class ConnectorsModule {}
