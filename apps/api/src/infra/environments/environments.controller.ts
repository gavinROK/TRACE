import { Body, Controller, Get, Inject, Param, Post, Req, UseGuards } from "@nestjs/common";
import { AuditLogService } from "../audit/audit-log.service";
import { InfraAuthenticatedRequest, TraceAccessGuard } from "../auth/trace-access.guard";
import { SignedInOnly } from "../authz/requires.decorator";
import { CreateEnvironmentDto } from "./dto/create-environment.dto";
import { EnvironmentsService } from "./environments.service";
import { Counts } from "../plan/counts.decorator";

@UseGuards(TraceAccessGuard)
@Controller("infra/environments")
export class EnvironmentsController {
  constructor(
    @Inject(EnvironmentsService) private readonly environmentsService: EnvironmentsService,
    @Inject(AuditLogService) private readonly auditLog: AuditLogService,
  ) {}

  @Get()
  list(@Req() req: InfraAuthenticatedRequest) {
    return this.environmentsService.list(req.principal);
  }

  @Get(":environmentId")
  get(@Param("environmentId") environmentId: string) {
    return this.environmentsService.get(environmentId);
  }

  /** Whether the caller may create one here is the organization's question; the service asks it. */
  @SignedInOnly()
  @Counts("environments")
  @Post()
  async create(@Req() req: InfraAuthenticatedRequest, @Body() dto: CreateEnvironmentDto) {
    const environment = await this.environmentsService.create(dto, req.principal);
    await this.auditLog.record({
      environmentId: environment.id,
      organizationId: environment.organizationId,
      actor: req.actor,
      action: "environment.create",
      targetType: "InfraEnvironment",
      targetId: environment.id,
      outcome: "success",
      detail: { name: dto.name, slug: dto.slug },
    });
    return environment;
  }
}
