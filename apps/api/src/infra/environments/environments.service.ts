import { BadRequestException, ConflictException, Inject, Injectable, NotFoundException } from "@nestjs/common";
import { PrismaService } from "../../prisma/prisma.service";
import { AuthorizationService } from "../authz/authorization.service";
import type { Principal } from "../authz/principal";
import { CreateEnvironmentDto } from "./dto/create-environment.dto";

@Injectable()
export class EnvironmentsService {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(AuthorizationService) private readonly authz: AuthorizationService,
  ) {}

  /** The environments the caller can see — never the ones they cannot. With no caller given (TRACE itself): all of them. */
  async list(who?: Principal | string) {
    const visible = who === undefined ? undefined : await this.authz.visibleEnvironmentIds(who);
    const environments = await this.prisma.infraEnvironment.findMany({
      where: visible === undefined ? undefined : { id: { in: visible } },
      orderBy: { name: "asc" },
      include: { _count: { select: { devices: true } } },
    });
    return environments.map((env) => ({
      id: env.id,
      organizationId: env.organizationId,
      name: env.name,
      slug: env.slug,
      description: env.description,
      deviceCount: env._count.devices,
      createdAt: env.createdAt,
    }));
  }

  async get(id: string) {
    const environment = await this.prisma.infraEnvironment.findUnique({ where: { id } });
    if (!environment) throw new NotFoundException("Environment not found");
    return environment;
  }

  /**
   * Creates an environment in an organization the caller administers.
   * With one organization — every installation today — there is nothing
   * to choose; with several, the request says which.
   */
  async create(dto: CreateEnvironmentDto, who: Principal) {
    const organizationId = dto.organizationId ?? (await this.onlyAdministeredOrganization(who));
    await this.authz.assertOrganization(who, organizationId, "admin");
    const existing = await this.prisma.infraEnvironment.findUnique({ where: { slug: dto.slug } });
    if (existing) throw new ConflictException(`Environment slug "${dto.slug}" already exists`);
    return this.prisma.infraEnvironment.create({ data: { name: dto.name, slug: dto.slug, description: dto.description, organizationId } });
  }

  private async onlyAdministeredOrganization(who: Principal): Promise<string> {
    if (who.kind !== "user") throw new BadRequestException("Say which organization the environment belongs to.");
    const administered = (await this.authz.organizationsOf(who.userId)).filter((organization) => organization.role === "OWNER" || organization.role === "ADMIN");
    if (administered.length === 1) return administered[0].id;
    throw new BadRequestException(administered.length === 0 ? "Only an owner or admin of an organization can create an environment." : "You administer more than one organization: say which one the environment belongs to (organizationId).");
  }
}
