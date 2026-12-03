import "reflect-metadata";
import { RequestMethod } from "@nestjs/common";
import { PERMISSIONS, ROLE_PERMISSIONS, type Permission } from "./authz/permissions";
import { REQUIRES, REQUIRES_INSTALLATION_ADMIN, REQUIRES_ORGANIZATION, SIGNED_IN_ONLY } from "./authz/requires.decorator";
import { InfraModule } from "./infra.module";

/**
 * What every route asks of the person calling it — the whole list.
 *
 * `TraceAccessGuard` enforces this; the table is what was reviewed. The
 * test walks every controller in the module graph, works out what the
 * guard will ask for each route (including the closed-by-default rule
 * for a route that says nothing), and fails if that differs from this
 * table in any way. Adding a route, or changing who may call one,
 * means changing this file in the same commit — so who can do what is
 * something that gets read, not something that drifts.
 *
 *   environment.read … environment.manage   the permission needed in that environment
 *   organization:member|admin|owner         standing in that organization
 *   installation-admin                      an owner or admin of an organization here
 *   signed-in                               anyone signed in
 *   public                                  no session at all (signing in, opening an invitation)
 */
const EXPECTED = `
DELETE infra/ai/settings/api-key                                                              installation-admin
DELETE infra/environments/:environmentId/access/:userId                                       environment.manage
DELETE infra/environments/:environmentId/ai/conversations/:conversationId                     environment.read
DELETE infra/environments/:environmentId/credentials/:credentialId                            credential.manage
DELETE infra/environments/:environmentId/devices/:deviceId                                    device.manage
DELETE infra/environments/:environmentId/topology/layout                                      device.manage
DELETE infra/environments/:environmentId/topology/links/:relationshipId                       device.manage
DELETE infra/environments/:environmentId/venya/session                                        integration.manage
DELETE infra/organizations/:organizationId/clients/:clientId                                  organization:admin
DELETE infra/organizations/:organizationId/invites/:inviteId                                  organization:admin
DELETE infra/organizations/:organizationId/mcp-connections/:clientId                          organization:admin
DELETE infra/organizations/:organizationId/members/:userId                                    organization:admin
GET    infra/ai/settings                                                                      signed-in
GET    infra/ai/settings/models                                                               signed-in
GET    infra/auth/me                                                                          signed-in
GET    infra/auth/status                                                                      public
GET    infra/environments                                                                     signed-in
GET    infra/environments/:environmentId                                                      environment.read
GET    infra/environments/:environmentId/access                                               environment.manage
GET    infra/environments/:environmentId/access/mine                                          environment.read
GET    infra/environments/:environmentId/ai/conversations                                     environment.read
GET    infra/environments/:environmentId/ai/conversations/:conversationId                     environment.read
GET    infra/environments/:environmentId/ai/conversations/:conversationId/pending-actions     audit.read
GET    infra/environments/:environmentId/ai/pending-actions                                   audit.read
GET    infra/environments/:environmentId/ai/pending-actions/:pendingActionId                  audit.read
GET    infra/environments/:environmentId/audit-log                                            audit.read
GET    infra/environments/:environmentId/console/runs                                         audit.read
GET    infra/environments/:environmentId/console/runs/:runId                                  audit.read
GET    infra/environments/:environmentId/credentials                                          credential.use
GET    infra/environments/:environmentId/devices                                              environment.read
GET    infra/environments/:environmentId/devices/:deviceId                                    environment.read
GET    infra/environments/:environmentId/devices/:deviceId/credential-enrollment-sessions/active  credential.manage
GET    infra/environments/:environmentId/devices/:deviceId/diagnostics                        environment.read
GET    infra/environments/:environmentId/devices/:deviceId/identity                           environment.read
GET    infra/environments/:environmentId/devices/:deviceId/metrics                            environment.read
GET    infra/environments/:environmentId/devices/:deviceId/next-step                          environment.read
GET    infra/environments/:environmentId/devices/:deviceId/routes                             environment.read
GET    infra/environments/:environmentId/devices/summary                                      environment.read
GET    infra/environments/:environmentId/discovery/arp                                        discovery.run
GET    infra/environments/:environmentId/discovery/interfaces                                 discovery.run
GET    infra/environments/:environmentId/discovery/local-network                              discovery.run
GET    infra/environments/:environmentId/pending                                              environment.read
GET    infra/environments/:environmentId/topology                                             environment.read
GET    infra/environments/:environmentId/venya/secrets                                        environment.read
GET    infra/environments/:environmentId/venya/status                                         environment.read
GET    infra/mcp/bridge.cjs                                                                   public
GET    infra/mcp/bridge.json                                                                  public
GET    infra/mcp/handshake                                                                    signed-in
GET    infra/mcp/install.sh                                                                   public
GET    infra/mcp/status                                                                       signed-in
GET    infra/organizations                                                                    signed-in
GET    infra/organizations/:organizationId                                                    organization:member
GET    infra/organizations/:organizationId/audit-log                                          organization:admin
GET    infra/organizations/:organizationId/clients                                            organization:admin
GET    infra/organizations/:organizationId/invites                                            organization:admin
GET    infra/organizations/:organizationId/mcp-connections                                    organization:admin
GET    infra/organizations/:organizationId/members                                            organization:admin
GET    infra/plan                                                                             signed-in
PATCH  infra/environments/:environmentId/ai/conversations/:conversationId                     environment.read
PATCH  infra/environments/:environmentId/devices/:deviceId                                    device.manage
PATCH  infra/environments/:environmentId/topology/layout                                      device.manage
PATCH  infra/organizations/:organizationId/members/:userId                                    organization:admin
POST   infra/ai/settings/api-key                                                              installation-admin
POST   infra/ai/settings/model                                                                installation-admin
POST   infra/auth/invites/accept                                                              public
POST   infra/auth/invites/describe                                                            public
POST   infra/auth/login                                                                       public
POST   infra/auth/logout                                                                      public
POST   infra/auth/password                                                                    signed-in
POST   infra/auth/setup                                                                       public
POST   infra/auth/webauthn/authentication-options                                             public
POST   infra/auth/webauthn/authentication-verify                                              public
POST   infra/auth/webauthn/registration-options                                               signed-in
POST   infra/auth/webauthn/registration-verify                                                signed-in
POST   infra/environments                                                                     signed-in
POST   infra/environments/:environmentId/ai/conversations                                     environment.read
POST   infra/environments/:environmentId/ai/conversations/:conversationId/messages            environment.read
POST   infra/environments/:environmentId/ai/pending-actions/:pendingActionId/approve          approval.decide
POST   infra/environments/:environmentId/ai/pending-actions/:pendingActionId/reject           approval.decide
POST   infra/environments/:environmentId/console/exec                                         command.execute
POST   infra/environments/:environmentId/console/exec-group                                   command.execute
POST   infra/environments/:environmentId/console/runs/:runId/cancel                           command.execute
POST   infra/environments/:environmentId/credential-enrollment-sessions/:sessionId/cancel     credential.manage
POST   infra/environments/:environmentId/credential-enrollment-sessions/:sessionId/complete   credential.manage
POST   infra/environments/:environmentId/credentials                                          credential.manage
POST   infra/environments/:environmentId/devices                                              device.manage
POST   infra/environments/:environmentId/devices/:deviceId/actions                            command.execute
POST   infra/environments/:environmentId/devices/:deviceId/check-health                       credential.use
POST   infra/environments/:environmentId/devices/:deviceId/credential-enrollment-sessions     credential.manage
POST   infra/environments/:environmentId/devices/:deviceId/diagnostics                        credential.use
POST   infra/environments/:environmentId/devices/:deviceId/identity/refresh                   discovery.run
POST   infra/environments/:environmentId/devices/:deviceId/next-step/answer                   credential.manage
POST   infra/environments/:environmentId/devices/:deviceId/next-step/identity                 route.manage
POST   infra/environments/:environmentId/devices/:deviceId/next-step/probe                    discovery.run
POST   infra/environments/:environmentId/devices/:deviceId/next-step/protocol                 device.manage
POST   infra/environments/:environmentId/devices/:deviceId/next-step/verify                   credential.use
POST   infra/environments/:environmentId/devices/:deviceId/routes/:routeId/accept-identity    route.manage
POST   infra/environments/:environmentId/devices/:deviceId/routes/:routeId/confirm-host-identity  route.manage
POST   infra/environments/:environmentId/devices/:deviceId/routes/:routeId/credential         credential.manage
POST   infra/environments/:environmentId/devices/:deviceId/routes/:routeId/forget-host-identity  route.manage
POST   infra/environments/:environmentId/devices/:deviceId/routes/:routeId/revoke             route.manage
POST   infra/environments/:environmentId/devices/:deviceId/routes/:routeId/trust              route.manage
POST   infra/environments/:environmentId/discovery/import                                     device.manage
POST   infra/environments/:environmentId/discovery/nmap                                       discovery.run
POST   infra/environments/:environmentId/discovery/ping                                       discovery.run
POST   infra/environments/:environmentId/discovery/proxmox/:hypervisorDeviceId                device.manage
POST   infra/environments/:environmentId/discovery/scan                                       discovery.run
POST   infra/environments/:environmentId/onboarding/:deviceId/verify                          credential.use
POST   infra/environments/:environmentId/onboarding/configure                                 device.manage
POST   infra/environments/:environmentId/topology/links                                       device.manage
POST   infra/environments/:environmentId/venya/connect                                        integration.manage
POST   infra/environments/:environmentId/venya/sync                                           integration.manage
POST   infra/mcp/enroll                                                                       public
POST   infra/organizations/:organizationId/clients                                            organization:admin
POST   infra/organizations/:organizationId/invites                                            organization:admin
POST   infra/organizations/:organizationId/mcp-connections                                    organization:admin
POST   infra/organizations/:organizationId/mcp-connections/:clientId/setup-code               organization:admin
PUT    infra/environments/:environmentId/access/:userId                                       environment.manage
`;

type Constructor = new (...args: never[]) => unknown;

function controllersOf(module: unknown, seen = new Set<unknown>()): Constructor[] {
  if (!module || seen.has(module)) return [];
  seen.add(module);
  const target = (module as { module?: unknown }).module ?? module; // a dynamic module wraps its class
  const own = (Reflect.getMetadata("controllers", target as object) ?? []) as Constructor[];
  const imports = (Reflect.getMetadata("imports", target as object) ?? []) as unknown[];
  return [...own, ...imports.flatMap((imported) => controllersOf(typeof imported === "function" && !(imported as { prototype?: unknown }).prototype ? (imported as () => unknown)() : imported, seen))];
}

interface Route {
  verb: string;
  path: string;
  safe: boolean;
  /** What the guard will ask, worked out the way the guard works it out. */
  asks: string;
  /** A state-changing route outside any environment or organization that names nobody it is for: the guard refuses it for everyone. */
  unreachable: boolean;
}

function walk(): Route[] {
  const routes: Route[] = [];
  for (const controller of new Set(controllersOf(InfraModule))) {
    const base = String(Reflect.getMetadata("path", controller) ?? "");
    const classGuards = (Reflect.getMetadata("__guards__", controller) ?? []) as { name: string }[];
    for (const name of Object.getOwnPropertyNames(controller.prototype)) {
      const handler = (controller.prototype as Record<string, unknown>)[name];
      if (typeof handler !== "function" || name === "constructor") continue;
      const method = Reflect.getMetadata("method", handler) as RequestMethod | undefined;
      if (method === undefined) continue;
      const guards = [...classGuards, ...((Reflect.getMetadata("__guards__", handler) ?? []) as { name: string }[])];
      const guarded = guards.some((guard) => guard.name === "TraceAccessGuard");
      const marked = <T>(key: string): T | undefined => (Reflect.getMetadata(key, handler) ?? Reflect.getMetadata(key, controller)) as T | undefined;
      const path = [base, String(Reflect.getMetadata("path", handler) ?? "")].flatMap((part) => part.split("/")).filter(Boolean).join("/");
      const safe = method === RequestMethod.GET || method === RequestMethod.HEAD || method === RequestMethod.OPTIONS;

      let asks: string;
      let unreachable = false;
      if (!guarded) asks = "public";
      else if (path.includes(":environmentId")) asks = marked<Permission>(REQUIRES) ?? (safe ? "environment.read" : "environment.manage");
      else if (path.includes(":organizationId")) asks = `organization:${marked<string>(REQUIRES_ORGANIZATION) ?? (safe ? "member" : "admin")}`;
      else if (marked<boolean>(REQUIRES_INSTALLATION_ADMIN)) asks = "installation-admin";
      else {
        asks = "signed-in";
        unreachable = !safe && !marked<boolean>(SIGNED_IN_ONLY);
      }
      routes.push({ verb: RequestMethod[method], path, safe, asks, unreachable });
    }
  }
  return routes;
}

describe("what every route asks of the person calling it", () => {
  const routes = walk();
  const expected = EXPECTED.trim().split("\n").map((line) => line.trim().split(/\s+/)).map(([verb, path, asks]) => `${verb} ${path} → ${asks}`).sort();

  it("found the routes (the walk itself works)", () => {
    expect(routes.length).toBeGreaterThan(90);
    expect(routes.some((route) => route.path.endsWith("console/exec"))).toBe(true);
  });

  it("is exactly the reviewed table", () => {
    expect(routes.map((route) => `${route.verb} ${route.path} → ${route.asks}`).sort()).toEqual(expected);
  });

  it("asks only for permissions that exist", () => {
    const known = new Set<string>([...PERMISSIONS, "organization:member", "organization:admin", "organization:owner", "installation-admin", "signed-in", "public"]);
    for (const route of routes) expect(known.has(route.asks)).toBe(true);
  });

  it("has no route the guard would refuse for everyone", () => {
    expect(routes.filter((route) => route.unreachable).map((route) => `${route.verb} ${route.path}`)).toEqual([]);
  });

  it("leaves nothing public except signing in, first-run setup, opening an invitation — and what a computer needs before it holds any access", () => {
    // Each of these is public because whoever calls it cannot have a session yet:
    //  - the installer and the bridge are this project's own open source, with nothing about this installation in them;
    //  - the exchange accepts only a setup code: single use, fifteen minutes, made by an administrator.
    const beforeAnyAccess = new Set(["GET infra/mcp/install.sh", "GET infra/mcp/bridge.cjs", "GET infra/mcp/bridge.json", "POST infra/mcp/enroll"]);
    const open = routes.filter((candidate) => candidate.asks === "public" && !candidate.path.startsWith("infra/auth/")).map((route) => `${route.verb} ${route.path}`);
    expect(open.sort()).toEqual([...beforeAnyAccess].sort());
  });

  it("a viewer can change nothing about a device, a credential, a route or the record — every such route asks for more", () => {
    const viewer = ROLE_PERMISSIONS.VIEWER;
    const changing = routes.filter((route) => !route.safe && route.path.includes(":environmentId") && viewer.has(route.asks as Permission));
    // What is left for a viewer to change: their own conversations with the assistant, whose tools are checked one by one.
    expect(changing.every((route) => route.path.includes("/ai/conversations"))).toBe(true);
  });

  it("deciding what is trusted is never open to an operator", () => {
    const operator = ROLE_PERMISSIONS.OPERATOR;
    for (const route of routes) {
      if (!/accept-identity|confirm-host-identity|forget-host-identity|\/trust$|\/revoke$|next-step\/answer|next-step\/identity|\/credentials$|credentials\/:credentialId|venya\/(connect|sync|session)|\/access/.test(route.path)) continue;
      if (route.safe && !route.path.endsWith("/access")) continue;
      if (route.path.endsWith("/access/mine")) continue;
      expect({ route: `${route.verb} ${route.path}`, openToOperator: operator.has(route.asks as Permission) }).toEqual({ route: `${route.verb} ${route.path}`, openToOperator: false });
    }
  });
});
