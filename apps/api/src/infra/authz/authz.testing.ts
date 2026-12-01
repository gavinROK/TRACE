import type { EnvironmentRole, OrganizationRole } from "@prisma/client";
import { AuthorizationService } from "./authorization.service";
import type { ClientCapability } from "./permissions";

interface Member {
  organizationId: string;
  userId: string;
  role: OrganizationRole;
  createdAt: Date;
}
interface Environment {
  id: string;
  organizationId: string;
  name: string;
}
interface Grant {
  environmentId: string;
  userId: string;
  role: EnvironmentRole;
}
export interface TestClient {
  id: string;
  name: string;
  organizationId: string;
  environmentIds: string[];
  capabilities: string[];
  tokenHash: string;
  revokedAt: Date | null;
  expiresAt: Date | null;
  lastUsedAt: Date | null;
}

/**
 * Organizations, people, environments, grants and programs, in memory —
 * with the real AuthorizationService over them. Tests say who is what
 * and ask the real service; nothing about the policy is re-implemented
 * here.
 */
export function buildAccessWorld() {
  const organizations: { id: string; name: string; slug: string }[] = [];
  const members: Member[] = [];
  const environments: Environment[] = [];
  const grants: Grant[] = [];
  const clients: TestClient[] = [];
  let clock = 0;

  const prisma = {
    infraEnvironment: {
      findUnique: jest.fn(async ({ where }: { where: { id: string } }) => environments.find((environment) => environment.id === where.id) ?? null),
      findMany: jest.fn(async ({ where }: { where?: { id?: { in: string[] }; organizationId?: string; OR?: { organizationId: { in: string[] }; grants?: { some: { userId: string } } }[] } }) =>
        environments.filter((environment) => {
          if (!where) return true;
          if (where.id && !where.id.in.includes(environment.id)) return false;
          if (where.organizationId && environment.organizationId !== where.organizationId) return false;
          if (where.OR) {
            return where.OR.some((branch) => branch.organizationId.in.includes(environment.organizationId) && (!branch.grants || grants.some((grant) => grant.environmentId === environment.id && grant.userId === branch.grants?.some.userId)));
          }
          return true;
        }),
      ),
    },
    organizationMember: {
      findUnique: jest.fn(async ({ where }: { where: { organizationId_userId: { organizationId: string; userId: string } } }) => members.find((member) => member.organizationId === where.organizationId_userId.organizationId && member.userId === where.organizationId_userId.userId) ?? null),
      findMany: jest.fn(async ({ where }: { where: { userId: string } }) =>
        members.filter((member) => member.userId === where.userId).map((member) => ({ ...member, organization: organizations.find((organization) => organization.id === member.organizationId) })),
      ),
      count: jest.fn(async ({ where }: { where: { userId: string; role: { in: OrganizationRole[] } } }) => members.filter((member) => member.userId === where.userId && where.role.in.includes(member.role)).length),
    },
    infraEnvironmentGrant: {
      findUnique: jest.fn(async ({ where }: { where: { environmentId_userId: { environmentId: string; userId: string } } }) => grants.find((grant) => grant.environmentId === where.environmentId_userId.environmentId && grant.userId === where.environmentId_userId.userId) ?? null),
    },
    infraApiClient: {
      findUnique: jest.fn(async ({ where }: { where: { id?: string; tokenHash?: string } }) => clients.find((client) => (where.id ? client.id === where.id : client.tokenHash === where.tokenHash)) ?? null),
      update: jest.fn(async ({ where, data }: { where: { id: string }; data: Partial<TestClient> }) => Object.assign(clients.find((client) => client.id === where.id) as TestClient, data)),
    },
  };

  const world = {
    prisma,
    authz: new AuthorizationService(prisma as never),
    organization(id: string) {
      organizations.push({ id, name: id, slug: id });
      return id;
    },
    /** A person and their standing in an organization. Returns the actor string a session for them would carry. */
    member(organizationId: string, userId: string, role: OrganizationRole) {
      members.push({ organizationId, userId, role, createdAt: new Date(++clock) });
      return `user:${userId}`;
    },
    removeMember(organizationId: string, userId: string) {
      const index = members.findIndex((member) => member.organizationId === organizationId && member.userId === userId);
      if (index >= 0) members.splice(index, 1);
    },
    environment(organizationId: string, id: string) {
      environments.push({ id, organizationId, name: id });
      return id;
    },
    grant(environmentId: string, userId: string, role: EnvironmentRole) {
      grants.push({ environmentId, userId, role });
    },
    client(id: string, organizationId: string, environmentIds: string[], capabilities: (ClientCapability | string)[], over: Partial<TestClient> = {}) {
      const client: TestClient = { id, name: id, organizationId, environmentIds, capabilities, tokenHash: `hash-of-${id}`, revokedAt: null, expiresAt: null, lastUsedAt: null, ...over };
      clients.push(client);
      return client;
    },
  };
  return world;
}

/**
 * The world most tests want: two organizations that must never see
 * each other, and one of every kind of person in the first.
 *
 *   acme:  env "prod", env "lab"
 *     owner   → OWNER                      (admin of both, implied)
 *     admin   → ADMIN                      (admin of both, implied)
 *     oscar   → MEMBER, OPERATOR in prod
 *     vera    → MEMBER, VIEWER in prod
 *     nobody  → MEMBER, no grant anywhere
 *   other: env "theirs"
 *     outsider → OWNER
 */
export function buildTwoOrganizations() {
  const world = buildAccessWorld();
  world.organization("acme");
  world.organization("other");
  world.environment("acme", "prod");
  world.environment("acme", "lab");
  world.environment("other", "theirs");
  const actors = {
    owner: world.member("acme", "owner", "OWNER"),
    admin: world.member("acme", "admin", "ADMIN"),
    operator: world.member("acme", "oscar", "MEMBER"),
    viewer: world.member("acme", "vera", "MEMBER"),
    nobody: world.member("acme", "nobody", "MEMBER"),
    outsider: world.member("other", "outsider", "OWNER"),
  };
  world.grant("prod", "oscar", "OPERATOR");
  world.grant("prod", "vera", "VIEWER");
  return { ...world, actors };
}
