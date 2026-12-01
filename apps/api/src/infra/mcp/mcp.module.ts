import { Module } from "@nestjs/common";
import { ThrottlerModule } from "@nestjs/throttler";
import { AuditModule } from "../audit/audit.module";
import { TraceAuthModule } from "../auth/trace-auth.module";
import { BridgeArtifactService } from "./bridge-artifact.service";
import { McpConnectionsController } from "./mcp-connections.controller";
import { McpConnectionsService } from "./mcp-connections.service";
import { McpPublicController } from "./mcp-public.controller";
import { McpStatusController } from "./mcp-status.controller";

@Module({
  imports: [TraceAuthModule, AuditModule, ThrottlerModule.forRoot([{ ttl: 60_000, limit: 120 }])],
  controllers: [McpStatusController, McpPublicController, McpConnectionsController],
  providers: [McpConnectionsService, BridgeArtifactService],
  exports: [McpConnectionsService],
})
export class McpModule {}
