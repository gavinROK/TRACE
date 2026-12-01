import { ExecutionContext, ForbiddenException, NotFoundException, UnauthorizedException } from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import { buildTwoOrganizations } from "../authz/authz.testing";
import { Requires, RequiresInstallationAdmin, RequiresOrganization, SignedInOnly } from "../authz/requires.decorator";
import { AgentRoute } from "./agent-route.decorator";
import { InfraAuthenticatedRequest, TraceAccessGuard, hashClientToken } from "./trace-access.guard";

class Handlers {
  plain() {}
  @AgentRoute("proposes")
  @Requires("command.execute")
  proposes() {}
  @AgentRoute("probes")
  @Requires("credential.use")
  probes() {}
  @Requires("audit.read")
  history() {}
  @Requires("credential.manage")
  enroll() {}
  @RequiresOrganization("owner")
  ownersOnly() {}
  @RequiresInstallationAdmin()
  installation() {}
  @SignedInOnly()
  anyoneSignedIn() {}
}
const h = Handlers.prototype;

interface Call {
  headers?: Record<string, string | undefined>;
  method?: string;
  handler?: () => void;
  params?: Record<string, string>;
}

function setup() {
  const world = buildTwoOrganizations();
  /** Session token → user id. */
  const sessions: Record<string, string> = { "s-owner": "owner", "s-admin": "admin", "s-operator": "oscar", "s-viewer": "vera", "s-nobody": "nobody", "s-outsider": "outsider" };
  const authService = { validateSessionToken: jest.fn(async (token: string) => (sessions[token] ? { id: sessions[token] } : undefined)) };
  const guard = new TraceAccessGuard(authService as never, new Reflector(), world.authz, world.prisma as never);
  const call = ({ headers = {}, method = "GET", handler = h.plain, params = {} }: Call) => {
    const request = { headers, method, params } as unknown as InfraAuthenticatedRequest;
    const context = { switchToHttp: () => ({ getRequest: () => request }), getHandler: () => handler, getClass: () => Handlers } as unknown as ExecutionContext;
    return { run: () => guard.canActivate(context), request };
  };
  const as = (session: string) => ({ cookie: `trace_session=${session}; other=1` });
  return { world, guard, call, as, authService };
}

describe("TraceAccessGuard", () => {
  const originalServiceToken = process.env.TRACE_MCP_SERVICE_TOKEN;
  const originalReadOnly = process.env.TRACE_MCP_READ_ONLY;
  const shared = { authorization: "Bearer mcp-secret-token" };
  const prod = { environmentId: "prod" };

  beforeEach(() => {
    process.env.TRACE_MCP_SERVICE_TOKEN = "mcp-secret-token";
    delete process.env.TRACE_MCP_READ_ONLY;
  });
  afterAll(() => {
    process.env.TRACE_MCP_SERVICE_TOKEN = originalServiceToken;
    process.env.TRACE_MCP_READ_ONLY = originalReadOnly;
  });

  describe("who is this?", () => {
    it("rejects a request with no cookie and no bearer token", async () => {
      await expect(setup().call({}).run()).rejects.toThrow(UnauthorizedException);
    });

    it("accepts a valid session and records the person", async () => {
      const t = setup();
      const { run, request } = t.call({ headers: t.as("s-owner") });
      await expect(run()).resolves.toBe(true);
      expect(request.actor).toBe("user:owner");
      expect(request.principal).toMatchObject({ kind: "user", userId: "owner" });
      expect(t.authService.validateSessionToken).toHaveBeenCalledWith("s-owner");
    });

    it("rejects an expired or unknown session token", async () => {
      const t = setup();
      await expect(t.call({ headers: t.as("expired") }).run()).rejects.toThrow(UnauthorizedException);
    });

    it("accepts the shared token and records it as a program", async () => {
      const { run, request } = setup().call({ headers: shared });
      await expect(run()).resolves.toBe(true);
      expect(request.actor).toBe("claude-mcp");
      expect(request.principal.kind).toBe("shared-token");
    });

    it("rejects near-misses of the shared token — a prefix, a longer string, different case, or an empty value", async () => {
      for (const presented of ["mcp-secret-toke", "mcp-secret-token-and-more", "MCP-SECRET-TOKEN", "mcp-secret-tokeN", "", "wrong-token"]) {
        await expect(setup().call({ headers: { authorization: `Bearer ${presented}` } }).run()).rejects.toThrow(UnauthorizedException);
      }
    });

    it("accepts a program's own token, looked up by its hash, and records which program it is", async () => {
      const t = setup();
      t.world.client("c1", "acme", ["prod"], ["read"], { tokenHash: hashClientToken("trace_abc123") });
      const { run, request } = t.call({ headers: { authorization: "Bearer trace_abc123" }, params: prod });
      await expect(run()).resolves.toBe(true);
      expect(request.actor).toBe("client:c1");
      expect(request.principal).toMatchObject({ kind: "client", organizationId: "acme" });
      expect(t.world.prisma.infraApiClient.update).toHaveBeenCalledWith(expect.objectContaining({ where: { id: "c1" } })); // noted as used
    });

    it("a revoked or expired program token is nobody — and a bad bearer token never falls back to the cookie beside it", async () => {
      const t = setup();
      t.world.client("gone", "acme", ["prod"], ["read"], { tokenHash: hashClientToken("trace_revoked"), revokedAt: new Date() });
      t.world.client("old", "acme", ["prod"], ["read"], { tokenHash: hashClientToken("trace_expired"), expiresAt: new Date(Date.now() - 1) });
      for (const token of ["trace_revoked", "trace_expired", "trace_never-issued"]) {
        await expect(t.call({ headers: { authorization: `Bearer ${token}`, ...t.as("s-owner") }, params: prod }).run()).rejects.toThrow(UnauthorizedException);
      }
    });

    it("says why a caller was not recognized, as a code a connection check can act on — and nothing about any token but the one presented", async () => {
      const t = setup();
      t.world.client("gone", "acme", ["prod"], ["read"], { tokenHash: hashClientToken("trace_revoked"), revokedAt: new Date() });
      t.world.client("old", "acme", ["prod"], ["read"], { tokenHash: hashClientToken("trace_expired"), expiresAt: new Date(Date.now() - 1) });
      const codeFor = async (headers: Record<string, string>) => {
        const error = (await t.call({ headers, params: prod }).run().catch((caught: unknown) => caught)) as UnauthorizedException;
        return (error.getResponse() as { code: string }).code;
      };
      expect(await codeFor({})).toBe("AUTH_REQUIRED");
      expect(await codeFor({ authorization: "Bearer trace_revoked" })).toBe("TOKEN_REVOKED");
      expect(await codeFor({ authorization: "Bearer trace_expired" })).toBe("TOKEN_EXPIRED");
      // A token TRACE never issued — including another installation's — is simply not recognized.
      expect(await codeFor({ authorization: "Bearer trace_never-issued" })).toBe("TOKEN_NOT_RECOGNIZED");
      expect(await codeFor({ authorization: "Bearer some-other-installations-shared-token" })).toBe("TOKEN_NOT_RECOGNIZED");
    });

    it("stops honouring the shared token when the installation switches it off", async () => {
      const t = setup();
      const withShared = () => t.call({ headers: { authorization: `Bearer ${process.env.TRACE_MCP_SERVICE_TOKEN}` }, params: prod }).run();
      await expect(withShared()).resolves.toBe(true);
      process.env.TRACE_MCP_SHARED_TOKEN = "off";
      try {
        await expect(withShared()).rejects.toThrow(UnauthorizedException);
      } finally {
        delete process.env.TRACE_MCP_SHARED_TOKEN;
      }
    });

    it("does not write 'last used' on every request", async () => {
      const t = setup();
      t.world.client("c1", "acme", ["prod"], ["read"], { tokenHash: hashClientToken("trace_abc123"), lastUsedAt: new Date() });
      await t.call({ headers: { authorization: "Bearer trace_abc123" }, params: prod }).run();
      expect(t.world.prisma.infraApiClient.update).not.toHaveBeenCalled();
    });
  });

  describe("may they do this, here? — environments", () => {
    it("a route that does not say is closed by default: reading takes access, changing anything takes an admin", async () => {
      const t = setup();
      await expect(t.call({ headers: t.as("s-viewer"), params: prod }).run()).resolves.toBe(true);
      await expect(t.call({ headers: t.as("s-viewer"), method: "POST", params: prod }).run()).rejects.toThrow(/needs the Admin role/);
      await expect(t.call({ headers: t.as("s-operator"), method: "DELETE", params: prod }).run()).rejects.toThrow(ForbiddenException);
      await expect(t.call({ headers: t.as("s-admin"), method: "POST", params: prod }).run()).resolves.toBe(true);
    });

    it("asks for the permission the route names", async () => {
      const t = setup();
      await expect(t.call({ headers: t.as("s-viewer"), handler: h.history, params: prod }).run()).rejects.toThrow(/Operator/);
      await expect(t.call({ headers: t.as("s-operator"), handler: h.history, params: prod }).run()).resolves.toBe(true);
      await expect(t.call({ headers: t.as("s-operator"), method: "POST", handler: h.proposes, params: prod }).run()).resolves.toBe(true);
      await expect(t.call({ headers: t.as("s-viewer"), method: "POST", handler: h.proposes, params: prod }).run()).rejects.toThrow(ForbiddenException);
      await expect(t.call({ headers: t.as("s-operator"), method: "POST", handler: h.enroll, params: prod }).run()).rejects.toThrow(/Admin/);
      await expect(t.call({ headers: t.as("s-owner"), method: "POST", handler: h.enroll, params: prod }).run()).resolves.toBe(true);
    });

    it("someone with no access gets 'not found' — the same as for an environment that does not exist", async () => {
      const t = setup();
      for (const [session, environmentId] of [["s-outsider", "prod"], ["s-owner", "theirs"], ["s-nobody", "prod"], ["s-operator", "lab"], ["s-owner", "no-such-environment"]]) {
        const error = await t.call({ headers: t.as(session), params: { environmentId } }).run().catch((caught: unknown) => caught);
        expect(error).toBeInstanceOf(NotFoundException);
        expect((error as Error).message).toBe("Environment not found");
      }
    });
  });

  describe("may they do this, here? — organizations and the installation", () => {
    it("an organization's routes take membership to read and an admin to change, unless the route says more", async () => {
      const t = setup();
      const acme = { organizationId: "acme" };
      await expect(t.call({ headers: t.as("s-viewer"), params: acme }).run()).resolves.toBe(true);
      await expect(t.call({ headers: t.as("s-viewer"), method: "POST", params: acme }).run()).rejects.toThrow(/owner or admin/);
      await expect(t.call({ headers: t.as("s-admin"), method: "POST", params: acme }).run()).resolves.toBe(true);
      await expect(t.call({ headers: t.as("s-admin"), method: "POST", handler: h.ownersOnly, params: acme }).run()).rejects.toThrow(/Only an owner/);
      await expect(t.call({ headers: t.as("s-owner"), method: "POST", handler: h.ownersOnly, params: acme }).run()).resolves.toBe(true);
      await expect(t.call({ headers: t.as("s-outsider"), params: acme }).run()).rejects.toThrow(NotFoundException);
      await expect(t.call({ headers: shared, params: acme }).run()).rejects.toThrow(/for people/);
    });

    it("an installation setting takes an owner or admin", async () => {
      const t = setup();
      await expect(t.call({ headers: t.as("s-operator"), method: "POST", handler: h.installation }).run()).rejects.toThrow(ForbiddenException);
      await expect(t.call({ headers: t.as("s-admin"), method: "POST", handler: h.installation }).run()).resolves.toBe(true);
    });

    it("a state-changing route that names no environment or organization and does not say who it is for is refused", async () => {
      const t = setup();
      await expect(t.call({ headers: t.as("s-owner"), method: "POST" }).run()).rejects.toThrow(/not open/);
      await expect(t.call({ headers: t.as("s-viewer"), method: "POST", handler: h.anyoneSignedIn }).run()).resolves.toBe(true);
      await expect(t.call({ headers: t.as("s-viewer") }).run()).resolves.toBe(true); // reading such a route only takes being signed in
    });
  });

  describe("a program is not an operator: deny by default", () => {
    it("reads, and calls the routes marked for it, in every environment the shared token always reached", async () => {
      const t = setup();
      await expect(t.call({ headers: shared, params: prod }).run()).resolves.toBe(true);
      await expect(t.call({ headers: shared, handler: h.history, params: { environmentId: "theirs" } }).run()).resolves.toBe(true);
      await expect(t.call({ headers: shared, method: "POST", handler: h.proposes, params: prod }).run()).resolves.toBe(true);
      await expect(t.call({ headers: shared, method: "POST", handler: h.probes, params: prod }).run()).resolves.toBe(true);
    });

    it("is refused every state-changing route that is not marked — whatever permission the route asks for", async () => {
      const t = setup();
      t.world.client("c1", "acme", ["prod"], ["read", "history", "probe", "propose"], { tokenHash: hashClientToken("trace_all") });
      for (const headers of [shared, { authorization: "Bearer trace_all" }]) {
        for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
          for (const handler of [h.plain, h.enroll, h.anyoneSignedIn, h.installation]) {
            await expect(t.call({ headers, method, handler, params: prod }).run()).rejects.toThrow(ForbiddenException);
          }
        }
      }
    });

    it("a program's own token is held to its environments and capabilities", async () => {
      const t = setup();
      t.world.client("reader", "acme", ["prod"], ["read"], { tokenHash: hashClientToken("trace_reader") });
      const reader = { authorization: "Bearer trace_reader" };
      await expect(t.call({ headers: reader, params: prod }).run()).resolves.toBe(true);
      await expect(t.call({ headers: reader, params: { environmentId: "lab" } }).run()).rejects.toThrow(NotFoundException);
      await expect(t.call({ headers: reader, params: { environmentId: "theirs" } }).run()).rejects.toThrow(NotFoundException);
      await expect(t.call({ headers: reader, handler: h.history, params: prod }).run()).rejects.toThrow(/"history" capability/);
      await expect(t.call({ headers: reader, method: "POST", handler: h.proposes, params: prod }).run()).rejects.toThrow(/"propose" capability/);
      await expect(t.call({ headers: reader, method: "POST", handler: h.probes, params: prod }).run()).rejects.toThrow(/"probe" capability/);
    });

    describe("TRACE_MCP_READ_ONLY", () => {
      beforeEach(() => {
        process.env.TRACE_MCP_READ_ONLY = "true";
      });

      it("restricts every program to safe methods, even on routes marked for it", async () => {
        const t = setup();
        t.world.client("c1", "acme", ["prod"], ["read", "propose"], { tokenHash: hashClientToken("trace_all") });
        for (const headers of [shared, { authorization: "Bearer trace_all" }]) {
          for (const method of ["GET", "HEAD", "OPTIONS"]) await expect(t.call({ headers, method, params: prod }).run()).resolves.toBe(true);
          await expect(t.call({ headers, method: "POST", handler: h.proposes, params: prod }).run()).rejects.toThrow(/TRACE_MCP_READ_ONLY/);
        }
      });

      it("never restricts a person", async () => {
        const t = setup();
        await expect(t.call({ headers: t.as("s-operator"), method: "POST", handler: h.proposes, params: prod }).run()).resolves.toBe(true);
      });
    });
  });
});
