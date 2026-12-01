import { Module } from "@nestjs/common";
import { AccessModule } from "../access/access.module";
import { ApprovalsModule } from "../approvals/approvals.module";
import { AuditModule } from "../audit/audit.module";
import { ProposalsService } from "./proposals.service";

/**
 * Sits above both the approval queue and the access resolver so that
 * neither has to know about the other: `ApprovalsModule` stays a leaf
 * (the credentials module imports it), and `AccessModule` depends only
 * on inventory, connectors and credentials.
 */
@Module({
  imports: [AccessModule, ApprovalsModule, AuditModule],
  providers: [ProposalsService],
  exports: [ProposalsService],
})
export class ProposalsModule {}
