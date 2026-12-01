import { BadRequestException, ConflictException, NotFoundException } from "@nestjs/common";
import { buildTwoOrganizations } from "../authz/authz.testing";
import type { Principal } from "../authz/principal";
import { EnvironmentsService } from "./environments.service";

describe("EnvironmentsService", () => {
  function build() {
    const world = buildTwoOrganizations();
    const rows = [
      { id: "prod", organizationId: "acme", name: "Production", slug: "prod", description: null, createdAt: new Date(), _count: { devices: 3 } },
      { id: "lab", organizationId: "acme", name: "Lab", slug: "lab", description: null, createdAt: new Date(), _count: { devices: 1 } },
      { id: "theirs", organizationId: "other", name: "Theirs", slug: "theirs", description: null, createdAt: new Date(), _count: { devices: 9 } },
    ];
    const prisma = {
      infraEnvironment: {
        findMany: jest.fn(async ({ where }: { where?: { id: { in: string[] } } }) => rows.filter((row) => !where || where.id.in.includes(row.id))),
        findUnique: jest.fn(async ({ where }: { where: { id?: string; slug?: string } }) => rows.find((row) => (where.id ? row.id === where.id : row.slug === where.slug)) ?? null),
        create: jest.fn(async ({ data }: { data: Record<string, unknown> }) => ({ id: "new", ...data })),
      },
    };
    const person = (userId: string): Principal => ({ kind: "user", actor: `user:${userId}`, userId });
    return { service: new EnvironmentsService(prisma as never, world.authz), prisma, person };
  }

  it("lists only the environments the caller can see, with their device counts", async () => {
    const t = build();
    await expect(t.service.list(t.person("owner"))).resolves.toEqual([expect.objectContaining({ id: "prod", organizationId: "acme", deviceCount: 3 }), expect.objectContaining({ id: "lab", deviceCount: 1 })]);
    await expect(t.service.list(t.person("vera"))).resolves.toEqual([expect.objectContaining({ id: "prod" })]);
    await expect(t.service.list(t.person("nobody"))).resolves.toEqual([]);
    await expect(t.service.list(t.person("outsider"))).resolves.toEqual([expect.objectContaining({ id: "theirs" })]);
    await expect(t.service.list("user:oscar")).resolves.toEqual([expect.objectContaining({ id: "prod" })]); // an actor string works the same
  });

  it("throws NotFoundException for a missing environment", async () => {
    await expect(build().service.get("missing")).rejects.toThrow(NotFoundException);
  });

  it("creates an environment in the one organization the caller administers", async () => {
    const t = build();
    await expect(t.service.create({ name: "Edge", slug: "edge" }, t.person("admin"))).resolves.toMatchObject({ name: "Edge", slug: "edge", organizationId: "acme" });
    expect(t.prisma.infraEnvironment.create).toHaveBeenCalledWith({ data: { name: "Edge", slug: "edge", description: undefined, organizationId: "acme" } });
  });

  it("refuses someone who administers nothing — a member cannot create an environment, and cannot name an organization to get one", async () => {
    const t = build();
    await expect(t.service.create({ name: "Mine", slug: "mine" }, t.person("oscar"))).rejects.toThrow(BadRequestException);
    await expect(t.service.create({ name: "Mine", slug: "mine", organizationId: "acme" }, t.person("oscar"))).rejects.toThrow(/owner or admin/);
    await expect(t.service.create({ name: "Mine", slug: "mine", organizationId: "other" }, t.person("owner"))).rejects.toThrow(NotFoundException); // not theirs: not there
    expect(t.prisma.infraEnvironment.create).not.toHaveBeenCalled();
  });

  it("refuses to create an environment with a duplicate slug", async () => {
    const t = build();
    await expect(t.service.create({ name: "Prod 2", slug: "prod" }, t.person("owner"))).rejects.toThrow(ConflictException);
    expect(t.prisma.infraEnvironment.create).not.toHaveBeenCalled();
  });
});
