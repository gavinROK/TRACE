import { Module } from "@nestjs/common";
import { PrismaModule } from "../../prisma/prisma.module";
import { ConnectorsModule } from "../connectors/connectors.module";
import { CredentialsModule } from "../credentials/credentials.module";
import { AccessResolverService } from "./access-resolver.service";
import { ExecutionBinderService } from "./execution-binder.service";

/**
 * How a device is reached, resolved in one place. Depends only on
 * inventory, connectors and credentials — never on the console, actions
 * or approvals, all of which depend on it.
 */
@Module({
  imports: [PrismaModule, ConnectorsModule, CredentialsModule],
  providers: [AccessResolverService, ExecutionBinderService],
  exports: [AccessResolverService, ExecutionBinderService],
})
export class AccessModule {}
