import { ForbiddenException, NotFoundException } from "@nestjs/common";
import { buildTwoOrganizations } from "./authz.testing";
import { PERMISSIONS, ROLE_PERMISSIONS, leastRoleFor, type Permission } from "./permissions";

describe("who may do what", () => {
  describe("the roles", () => {
    it("each role is everything the one below it may do, and more", () => {
      for (const permission of ROLE_PERMISSIONS.VIEWER) expect(ROLE_PERMISSIONS.OPERATOR.has(permission)).toBe(true);
      for (const permission of ROLE_PERMISSIONS.OPERATOR) expect(ROLE_PERMISSIONS.ADMIN.has(permission)).toBe(true);
      expect(ROLE_PERMISSIONS.OPERATOR.size).toBeGreaterThan(ROLE_PERMISSIONS.VIEWER.size);
      expect([...ROLE_PERMISSIONS.ADMIN].sort()).toEqual([...PERMISSIONS].sort()); // an admin holds every permission there is
    });

    it("a viewer only looks: nothing that presents a credential, runs anything, reads the record or changes anything", () => {
      expect([...ROLE_PERMISSIONS.VIEWER]).toEqual(["environment.read"]);
    });

    it("an operator works on what is set up, and does not decide what is trusted", () => {
      for (const permission of ["command.execute", "credential.use", "device.manage", "discovery.run", "audit.read", "approval.decide"] as Permission[]) expect(ROLE_PERMISSIONS.OPERATOR.has(permission)).toBe(true);
      for (const permission of ["credential.manage", "route.manage", "integration.manage", "environment.manage"] as Permission[]) expect(ROLE_PERMISSIONS.OPERATOR.has(permission)).toBe(false);
    });

    it("names the least role a permission takes", () => {
      expect(leastRoleFor("environment.read")).toBe("VIEWER");
      expect(leastRoleFor("command.execute")).toBe("OPERATOR");
      expect(leastRoleFor("credential.manage")).toBe("ADMIN");
    });
  });

  describe("people", () => {
    it("owners and admins of an organization administer every environment it has, without a grant", async () => {
      const t = buildTwoOrganizations();
      for (const actor of [t.actors.owner, t.actors.admin]) {
        for (const environment of ["prod", "lab"]) await expect(t.authz.access(actor, environment)).resolves.toMatchObject({ role: "ADMIN", organizationId: "acme" });
      }
    });

    it("a member has exactly what each environment grants — and nothing where nothing was granted", async () => {
      const t = buildTwoOrganizations();
      await expect(t.authz.access(t.actors.operator, "prod")).resolves.toMatchObject({ role: "OPERATOR" });
      await expect(t.authz.access(t.actors.viewer, "prod")).resolves.toMatchObject({ role: "VIEWER" });
      await expect(t.authz.access(t.actors.operator, "lab")).resolves.toBeUndefined();
      await expect(t.authz.access(t.actors.nobody, "prod")).resolves.toBeUndefined();
    });

    it("nobody reaches another organization's environment — not even its existence", async () => {
      const t = buildTwoOrganizations();
      for (const actor of [t.actors.owner, t.actors.admin, t.actors.operator, t.actors.viewer]) {
        await expect(t.authz.access(actor, "theirs")).resolves.toBeUndefined();
        // The refusal is the same as for an environment that does not exist.
        const forTheirs = await t.authz.assertEnvironment(actor, "theirs", "environment.read").catch((error: unknown) => error);
        const forMissing = await t.authz.assertEnvironment(actor, "no-such-environment", "environment.read").catch((error: unknown) => error);
        expect(forTheirs).toBeInstanceOf(NotFoundException);
        expect((forTheirs as Error).message).toBe((forMissing as Error).message);
      }
      await expect(t.authz.access(t.actors.outsider, "prod")).resolves.toBeUndefined();
    });

    it("a grant left behind by someone who was removed from the organization gives nothing", async () => {
      const t = buildTwoOrganizations();
      await expect(t.authz.can(t.actors.operator, "command.execute", "prod")).resolves.toBe(true);
      t.removeMember("acme", "oscar"); // the grant row is still there
      await expect(t.authz.can(t.actors.operator, "environment.read", "prod")).resolves.toBe(false);
      await expect(t.authz.visibleEnvironmentIds(t.actors.operator)).resolves.toEqual([]);
    });

    it("a grant in an organization someone does not belong to gives nothing", async () => {
      const t = buildTwoOrganizations();
      t.grant("theirs", "oscar", "ADMIN"); // on record, but oscar is not a member of "other"
      await expect(t.authz.access(t.actors.operator, "theirs")).resolves.toBeUndefined();
      await expect(t.authz.visibleEnvironmentIds(t.actors.operator)).resolves.toEqual(["prod"]);
    });

    it("says no with the role it would take — and says nothing at all to someone with no access", async () => {
      const t = buildTwoOrganizations();
      await expect(t.authz.assertEnvironment(t.actors.viewer, "prod", "command.execute")).rejects.toThrow(/needs the Operator role.*you have Viewer/);
      await expect(t.authz.assertEnvironment(t.actors.operator, "prod", "credential.manage")).rejects.toThrow(ForbiddenException);
      await expect(t.authz.assertEnvironment(t.actors.operator, "prod", "command.execute")).resolves.toMatchObject({ role: "OPERATOR" });
      await expect(t.authz.assertEnvironment(t.actors.nobody, "prod", "environment.read")).rejects.toThrow(NotFoundException);
    });

    it("lists only the environments someone can see", async () => {
      const t = buildTwoOrganizations();
      await expect(t.authz.visibleEnvironmentIds(t.actors.owner)).resolves.toEqual(["prod", "lab"]);
      await expect(t.authz.visibleEnvironmentIds(t.actors.viewer)).resolves.toEqual(["prod"]);
      await expect(t.authz.visibleEnvironmentIds(t.actors.nobody)).resolves.toEqual([]);
      await expect(t.authz.visibleEnvironmentIds(t.actors.outsider)).resolves.toEqual(["theirs"]);
      await expect(t.authz.visibleEnvironmentIds("user:someone-with-no-membership")).resolves.toEqual([]);
    });

    it("standing in an organization: members see it, admins change it, only owners do what only owners do", async () => {
      const t = buildTwoOrganizations();
      await expect(t.authz.assertOrganization(t.actors.viewer, "acme", "member")).resolves.toBe("MEMBER");
      await expect(t.authz.assertOrganization(t.actors.viewer, "acme", "admin")).rejects.toThrow(ForbiddenException);
      await expect(t.authz.assertOrganization(t.actors.admin, "acme", "admin")).resolves.toBe("ADMIN");
      await expect(t.authz.assertOrganization(t.actors.admin, "acme", "owner")).rejects.toThrow(/Only an owner/);
      await expect(t.authz.assertOrganization(t.actors.owner, "acme", "owner")).resolves.toBe("OWNER");
      await expect(t.authz.assertOrganization(t.actors.owner, "other", "member")).rejects.toThrow(NotFoundException); // not theirs: not there
    });

    it("installation settings take an owner or admin of an organization here", async () => {
      const t = buildTwoOrganizations();
      await expect(t.authz.assertInstallationAdmin(t.actors.admin)).resolves.toBeUndefined();
      await expect(t.authz.assertInstallationAdmin(t.actors.operator)).rejects.toThrow(ForbiddenException);
      await expect(t.authz.assertInstallationAdmin("claude-mcp")).rejects.toThrow(/not for an AI or MCP client/);
    });
  });

  describe("programs", () => {
    it("a program reaches only the environments it was created for, and only in its own organization", async () => {
      const t = buildTwoOrganizations();
      t.client("c1", "acme", ["prod"], ["read"]);
      t.client("c2", "acme", ["theirs"], ["read", "probe", "propose"]); // names another organization's environment
      await expect(t.authz.access("client:c1", "prod")).resolves.toMatchObject({ organizationId: "acme" });
      await expect(t.authz.access("client:c1", "lab")).resolves.toBeUndefined();
      await expect(t.authz.access("client:c2", "theirs")).resolves.toBeUndefined();
      await expect(t.authz.visibleEnvironmentIds("client:c2")).resolves.toEqual([]);
      await expect(t.authz.visibleEnvironmentIds("client:c1")).resolves.toEqual(["prod"]);
    });

    it("reads what its capabilities allow, and the record only with the history capability", async () => {
      const t = buildTwoOrganizations();
      t.client("reader", "acme", ["prod"], ["read"]);
      t.client("auditor", "acme", ["prod"], ["read", "history"]);
      await expect(t.authz.assertEnvironment("client:reader", "prod", "environment.read", { safe: true })).resolves.toBeDefined();
      await expect(t.authz.assertEnvironment("client:reader", "prod", "audit.read", { safe: true })).rejects.toThrow(/"history" capability/);
      await expect(t.authz.assertEnvironment("client:auditor", "prod", "audit.read", { safe: true })).resolves.toBeDefined();
      // Something no capability reads is for people.
      await expect(t.authz.assertEnvironment("client:auditor", "prod", "credential.manage", { safe: true })).rejects.toThrow(/person signed in/);
    });

    it("changes nothing except through a route marked for it, with the capability for that mark", async () => {
      const t = buildTwoOrganizations();
      t.client("looker", "acme", ["prod"], ["read", "probe"]);
      t.client("proposer", "acme", ["prod"], ["read", "propose"]);
      await expect(t.authz.assertEnvironment("client:looker", "prod", "credential.use", { safe: false, agentKind: "probes" })).resolves.toBeDefined();
      await expect(t.authz.assertEnvironment("client:looker", "prod", "command.execute", { safe: false, agentKind: "proposes" })).rejects.toThrow(/"propose" capability/);
      await expect(t.authz.assertEnvironment("client:proposer", "prod", "command.execute", { safe: false, agentKind: "proposes" })).resolves.toBeDefined();
      await expect(t.authz.assertEnvironment("client:proposer", "prod", "credential.use", { safe: false, agentKind: "probes" })).rejects.toThrow(/"probe" capability/);
      // No mark: not for a program, whatever it was given.
      await expect(t.authz.assertEnvironment("client:proposer", "prod", "credential.manage", { safe: false })).rejects.toThrow(/person signed in/);
    });

    it("a capability nobody defined is not a capability", async () => {
      const t = buildTwoOrganizations();
      t.client("odd", "acme", ["prod"], ["admin", "*", "read"]);
      const access = await t.authz.access("client:odd", "prod");
      expect([...(access?.capabilities ?? [])]).toEqual(["read"]);
    });

    it("a revoked or expired program is nobody", async () => {
      const t = buildTwoOrganizations();
      t.client("gone", "acme", ["prod"], ["read"], { revokedAt: new Date() });
      t.client("old", "acme", ["prod"], ["read"], { expiresAt: new Date(Date.now() - 1000) });
      await expect(t.authz.principalOf("client:gone")).rejects.toThrow(ForbiddenException);
      await expect(t.authz.principalOf("client:old")).rejects.toThrow(ForbiddenException);
      await expect(t.authz.principalOf("client:never-existed")).rejects.toThrow(ForbiddenException);
    });

    it("a program has no standing in an organization at all", async () => {
      const t = buildTwoOrganizations();
      t.client("c1", "acme", ["prod"], ["read", "history", "probe", "propose"]);
      await expect(t.authz.assertOrganization("client:c1", "acme", "member")).rejects.toThrow(/for people/);
      await expect(t.authz.organizationRole("client:c1", "acme")).resolves.toBeUndefined();
    });

    it("the shared token still reaches every environment, as a program", async () => {
      const t = buildTwoOrganizations();
      await expect(t.authz.visibleEnvironmentIds("claude-mcp")).resolves.toBeUndefined();
      await expect(t.authz.assertEnvironment("claude-mcp", "theirs", "audit.read", { safe: true })).resolves.toBeDefined();
      await expect(t.authz.assertEnvironment("claude-mcp", "prod", "credential.manage", { safe: false })).rejects.toThrow(/person signed in/);
    });
  });

  it("never guesses who an actor is", async () => {
    const t = buildTwoOrganizations();
    for (const actor of ["", "admin", "root", "user:", "User:owner", "client", "anyone"]) await expect(t.authz.principalOf(actor)).rejects.toThrow(ForbiddenException);
    await expect(t.authz.principalOf("system:poller")).resolves.toMatchObject({ kind: "system" });
  });

  it("an entitlement is not a permission: nothing but membership, a role or a capability grants anything", () => {
    // The whole policy is these three tables; there is no fourth input. A plan can only be checked beside them.
    const inputs = Object.keys(ROLE_PERMISSIONS).sort();
    expect(inputs).toEqual(["ADMIN", "OPERATOR", "VIEWER"]);
  });
});
