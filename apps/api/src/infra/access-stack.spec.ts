import "reflect-metadata";
import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as nodePath from "node:path";
import { promisify } from "node:util";
import { RequestMethod, type INestApplication } from "@nestjs/common";
import type { PrismaClient } from "@prisma/client";
import * as bcrypt from "bcryptjs";
import { assertThrowawayDatabase, bootStackApp, createStackPrisma, stackCaller, truncateStackTables, type StackResponse } from "../testing/stack.testing";
import { ROLE_PERMISSIONS, type Permission } from "./authz/permissions";
import { REQUIRES } from "./authz/requires.decorator";
import { InfraModule } from "./infra.module";

/**
 * FULL-STACK INTEGRATION — who may see and do what.
 *
 * The real TRACE API on a real PostgreSQL database: HTTP, the access
 * guard, validation, every service, real sessions, real invitations,
 * real API-client tokens. Started by test/execution-stack/run.sh;
 * skipped unless TRACE_STACK_DATABASE_URL is set.
 *
 * Two organizations that must never see each other, and one of every
 * kind of person in the first:
 *
 *   Home (acme)   environments: prod, lab
 *     owner     OWNER                     admin everywhere, implied
 *     admin     ADMIN                     admin everywhere, implied
 *     operator  MEMBER — OPERATOR in prod
 *     viewer    MEMBER — VIEWER in prod
 *     nobody    MEMBER — no access granted anywhere
 *   Other         environment: theirs
 *     outsider  OWNER
 *
 * Not real here: there are no devices to reach (nothing is listening at
 * the addresses used), so this proves who is let through to an
 * operation, not what the operation then does — that is the execution
 * suite next to this one.
 */
const DB_URL = process.env.TRACE_STACK_DATABASE_URL;
const describeStack = DB_URL ? describe : describe.skip;

type Headers = Record<string, string>;
type Constructor = new (...args: never[]) => unknown;

function controllersOf(module: unknown, seen = new Set<unknown>()): Constructor[] {
  if (!module || seen.has(module)) return [];
  seen.add(module);
  const target = (module as { module?: unknown }).module ?? module;
  const own = (Reflect.getMetadata("controllers", target as object) ?? []) as Constructor[];
  const imports = (Reflect.getMetadata("imports", target as object) ?? []) as unknown[];
  return [...own, ...imports.flatMap((imported) => controllersOf(typeof imported === "function" && !(imported as { prototype?: unknown }).prototype ? (imported as () => unknown)() : imported, seen))];
}

/** Every route under an environment, with the permission the guard will ask for it. */
function environmentRoutes(): { verb: string; path: string; asks: Permission; safe: boolean }[] {
  const routes: { verb: string; path: string; asks: Permission; safe: boolean }[] = [];
  for (const controller of new Set(controllersOf(InfraModule))) {
    const base = String(Reflect.getMetadata("path", controller) ?? "");
    for (const name of Object.getOwnPropertyNames(controller.prototype)) {
      const handler = (controller.prototype as Record<string, unknown>)[name];
      if (typeof handler !== "function" || name === "constructor") continue;
      const method = Reflect.getMetadata("method", handler) as RequestMethod | undefined;
      if (method === undefined) continue;
      const path = [base, String(Reflect.getMetadata("path", handler) ?? "")].flatMap((part) => part.split("/")).filter(Boolean).join("/");
      if (!path.includes(":environmentId")) continue;
      const safe = method === RequestMethod.GET;
      const asks = ((Reflect.getMetadata(REQUIRES, handler) ?? Reflect.getMetadata(REQUIRES, controller)) as Permission | undefined) ?? (safe ? "environment.read" : "environment.manage");
      routes.push({ verb: RequestMethod[method], path: `/${path}`, asks, safe });
    }
  }
  return routes.sort((a, b) => `${a.path} ${a.verb}`.localeCompare(`${b.path} ${b.verb}`));
}

describeStack("access between people, organizations and programs, full stack (real API, real PostgreSQL)", () => {
  jest.setTimeout(180_000);
  const SHARED_TOKEN = "stack-shared-token";
  const PASSWORD = "correct horse battery staple 42";
  let prisma: PrismaClient;
  let app: INestApplication;
  let origin: string;
  const call = stackCaller(() => origin);
  const sessionOf = (response: StackResponse): Headers => ({ Cookie: String(response.cookie).split(";")[0] });

  let acme: string;
  let prod: string;
  let lab: string;
  let theirs: string;
  const people = {} as Record<"owner" | "admin" | "operator" | "viewer" | "nobody" | "outsider", Headers>;
  const userIds = {} as Record<keyof typeof people, string>;
  /** Things that exist in prod (acme) and in theirs (other). */
  const inProd = {} as { device: string; deviceName: string; credential: string; route: string; pending: string; conversation: string; labDevice: string };
  const inTheirs = {} as { device: string; credential: string; route: string };

  const env = (id: string, suffix = "") => `/infra/environments/${id}${suffix}`;
  const org = (id: string, suffix = "") => `/infra/organizations/${id}${suffix}`;
  const idOf = async (headers: Headers) => String((await call("GET", "/infra/auth/me", headers)).json.actor).replace("user:", "");

  /** An owner or admin invites; the invited person opens the link and chooses a password. Returns their session. */
  const join = async (email: string, role: string, grants: { environmentId: string; role: string }[] = [], inviter: Headers = people.owner): Promise<Headers> => {
    const invited = await call("POST", org(acme, "/invites"), inviter, { email, role, grants });
    expect(invited.status).toBe(201);
    expect(invited.json).toMatchObject({ added: false });
    const accepted = await call("POST", "/infra/auth/invites/accept", {}, { token: String(invited.json.token), password: PASSWORD });
    expect(accepted.status).toBe(201);
    return sessionOf(accepted);
  };

  beforeAll(async () => {
    assertThrowawayDatabase(DB_URL as string);
    process.env.TRACE_MASTER_KEY = randomBytes(32).toString("base64");
    process.env.TRACE_MCP_SERVICE_TOKEN = SHARED_TOKEN;
    process.env.TRACE_DISCOVERY_SCOPES = ""; // nothing may be scanned: this suite only asks who is let through
    delete process.env.TRACE_MCP_READ_ONLY;

    prisma = createStackPrisma(DB_URL as string);
    await truncateStackTables(prisma);
    ({ app, origin } = await bootStackApp(prisma));

    // The first account owns the organization first-run setup creates.
    const setup = await call("POST", "/infra/auth/setup", {}, { email: "Owner@Acme.test", password: PASSWORD });
    expect(setup.status).toBe(201);
    people.owner = sessionOf(setup);
    const mine = (await call("GET", "/infra/organizations", people.owner)).json as unknown as { id: string; role: string }[];
    expect(mine).toEqual([expect.objectContaining({ name: "Home", role: "OWNER" })]);
    acme = mine[0].id;

    prod = String((await call("POST", "/infra/environments", people.owner, { name: "Production", slug: "prod" })).json.id);
    lab = String((await call("POST", "/infra/environments", people.owner, { name: "Lab", slug: "lab" })).json.id);

    people.admin = await join("admin@acme.test", "ADMIN");
    people.operator = await join("operator@acme.test", "MEMBER", [{ environmentId: prod, role: "OPERATOR" }]);
    people.viewer = await join("viewer@acme.test", "MEMBER", [{ environmentId: prod, role: "VIEWER" }]);
    people.nobody = await join("nobody@acme.test", "MEMBER");

    // A second organization, made the only way one can be today: directly. Its owner then signs in like anyone.
    const outsider = await prisma.traceUser.create({ data: { email: "outsider@other.test", passwordHash: await bcrypt.hash(PASSWORD, 4) } });
    await prisma.organization.create({ data: { name: "Other", slug: "other", members: { create: { userId: outsider.id, role: "OWNER" } } } });
    const signedIn = await call("POST", "/infra/auth/login", {}, { email: "outsider@other.test", password: PASSWORD });
    expect(signedIn.status).toBe(201);
    people.outsider = sessionOf(signedIn);
    theirs = String((await call("POST", "/infra/environments", people.outsider, { name: "Theirs", slug: "theirs" })).json.id);
    for (const name of Object.keys(people) as (keyof typeof people)[]) userIds[name] = await idOf(people[name]);

    // Things worth protecting, in each organization.
    const make = async (headers: Headers, environmentId: string, name: string) => {
      const device = await call("POST", env(environmentId, "/devices"), headers, { name, category: "SERVER", ipAddresses: ["127.0.0.1"], managementPort: 9, managementProtocols: ["SSH"] });
      expect(device.status).toBe(201);
      const credential = await call("POST", env(environmentId, "/credentials"), headers, { label: `${name} key`, protocol: "SSH", deviceId: device.json.id, payload: { username: "root", password: `secret-of-${name}` } });
      expect(credential.status).toBe(201);
      const routes = (await call("GET", env(environmentId, `/devices/${String(device.json.id)}/routes`), headers)).json as unknown as { id: string }[];
      expect(routes).toHaveLength(1);
      return { device: String(device.json.id), credential: String(credential.json.id), route: routes[0].id };
    };
    Object.assign(inProd, await make(people.owner, prod, "acme-db-1"), { deviceName: "acme-db-1" });
    Object.assign(inTheirs, await make(people.outsider, theirs, "their-box"));
    inProd.labDevice = (await make(people.owner, lab, "acme-lab-1")).device;
    // Something waiting for approval (proposed by a program), and a conversation of the owner's.
    const proposed = await call("PATCH", env(prod, `/devices/${inProd.device}`), { Authorization: `Bearer ${SHARED_TOKEN}` }, { tags: ["proposed-by-a-program"] });
    expect(proposed.json).toMatchObject({ pending: true });
    inProd.pending = String(proposed.json.pendingActionId);
    inProd.conversation = String((await call("POST", env(prod, "/ai/conversations"), people.owner, {})).json.id);
  });

  afterAll(async () => {
    await app?.close();
    await prisma?.$disconnect();
    delete process.env.TRACE_DISCOVERY_SCOPES;
  });

  // ---------------------------------------------------------------------

  describe("every route under an environment, one by one", () => {
    const routes = environmentRoutes();
    /** A concrete address for a route: the environment given, and ids that match nothing. */
    const concrete = (path: string, environmentId: string) => path.replace(":environmentId", environmentId).replace(/:[A-Za-z]+/g, "no-such-thing");

    it("there are many of them, and the walk found them", () => {
      expect(routes.length).toBeGreaterThan(60);
    });

    it("without signing in: every one answers 401", async () => {
      for (const route of routes) {
        const response = await call(route.verb, concrete(route.path, prod), {}, route.safe ? undefined : {});
        expect({ route: `${route.verb} ${route.path}`, status: response.status }).toEqual({ route: `${route.verb} ${route.path}`, status: 401 });
      }
    });

    it("someone from another organization, and a member with no access here: every one answers 'not found', exactly as for an environment that does not exist", async () => {
      const missing = await call("GET", env("no-such-environment", "/devices"), people.outsider);
      expect(missing.status).toBe(404);
      for (const [who, environmentId] of [["outsider", prod], ["nobody", prod], ["operator", lab], ["owner", theirs]] as const) {
        for (const route of routes) {
          const response = await call(route.verb, concrete(route.path, environmentId), people[who], route.safe ? undefined : {});
          expect({ who, route: `${route.verb} ${route.path}`, status: response.status, message: response.json?.message }).toEqual({ who, route: `${route.verb} ${route.path}`, status: 404, message: missing.json.message });
        }
      }
    });

    it("a viewer, an operator and an admin: each is refused exactly what their role does not carry, and let through to everything it does", async () => {
      for (const [who, role] of [["viewer", "VIEWER"], ["operator", "OPERATOR"], ["admin", "ADMIN"], ["owner", "ADMIN"]] as const) {
        for (const route of routes) {
          const allowed = ROLE_PERMISSIONS[role].has(route.asks);
          const response = await call(route.verb, concrete(route.path, prod), people[who], route.safe ? undefined : {});
          const label = `${who}: ${route.verb} ${route.path} (asks ${route.asks})`;
          if (!allowed) {
            expect({ label, status: response.status }).toEqual({ label, status: 403 });
            expect(String(response.json.message)).toMatch(/needs the (Operator|Admin) role/);
          } else {
            // Let through to the operation: whatever it then says about ids that match nothing, it is not a refusal of the person.
            expect({ label, refused: response.status === 401 || response.status === 403 || response.json?.message === missing404 }).toEqual({ label, refused: false });
          }
        }
      }
    });
    const missing404 = "Environment not found";

    it("the shared token: reads, and reaches only the state-changing routes marked for it", async () => {
      const shared = { Authorization: `Bearer ${SHARED_TOKEN}` };
      const open = new Set(["console/exec", "console/exec-group", "devices/:deviceId/actions", "devices/:deviceId", "devices/:deviceId/credential-enrollment-sessions", "onboarding/configure", "devices/:deviceId/check-health", "devices/:deviceId/diagnostics", "discovery/scan", "onboarding/:deviceId/verify"]);
      for (const route of routes.filter((candidate) => !candidate.safe)) {
        const suffix = route.path.replace("/infra/environments/:environmentId/", "");
        const marked = open.has(suffix) && (route.verb === "POST" || (route.verb === "PATCH" && suffix === "devices/:deviceId"));
        const response = await call(route.verb, concrete(route.path, prod), shared, {});
        const label = `${route.verb} ${route.path}`;
        if (marked) expect({ label, refusedAsProgram: response.status === 403 && /AI or MCP client/.test(String(response.json.message)) }).toEqual({ label, refusedAsProgram: false });
        else expect({ label, status: response.status }).toEqual({ label, status: 403 });
      }
    });
  });

  // ---------------------------------------------------------------------

  describe("an id from somewhere else, through an environment you do have", () => {
    /** The outsider administers "theirs". Nothing below may reach into acme through it. */
    const through = (suffix: string) => env(theirs, suffix);
    const acmeDevice = () => prisma.infraDevice.findUniqueOrThrow({ where: { id: inProd.device } });

    it("cannot read another organization's device, its identity, its routes, its metrics or its next step", async () => {
      for (const suffix of ["", "/identity", "/next-step", "/metrics", "/diagnostics"]) {
        const response = await call("GET", through(`/devices/${inProd.device}${suffix}`), people.outsider);
        expect({ suffix, status: response.status }).toEqual({ suffix, status: 404 });
        expect(response.text).not.toContain("acme-db-1");
      }
      const routes = await call("GET", through(`/devices/${inProd.device}/routes`), people.outsider);
      expect(routes.text).not.toContain(inProd.route);
      expect(routes.status === 404 || routes.text === "[]").toBe(true);
    });

    it("cannot change, delete, check, diagnose, act on or run a command against it", async () => {
      const attempts: [string, string, unknown][] = [
        ["PATCH", `/devices/${inProd.device}`, { name: "taken-over" }],
        ["DELETE", `/devices/${inProd.device}`, undefined],
        ["POST", `/devices/${inProd.device}/check-health`, {}],
        ["POST", `/devices/${inProd.device}/diagnostics`, { name: "os_info" }],
        ["POST", `/devices/${inProd.device}/actions`, { action: "start" }],
        ["POST", `/devices/${inProd.device}/identity/refresh`, {}],
        ["POST", `/devices/${inProd.device}/next-step/probe`, {}],
        ["POST", `/devices/${inProd.device}/next-step/verify`, {}],
        ["POST", `/onboarding/${inProd.device}/verify`, {}],
        ["POST", `/discovery/proxmox/${inProd.device}`, {}],
        ["POST", "/console/exec", { deviceName: "acme-db-1", command: "id" }],
      ];
      for (const [verb, suffix, body] of attempts) {
        const response = await call(verb, through(suffix), people.outsider, body);
        expect({ attempt: `${verb} ${suffix}`, status: response.status }).toEqual({ attempt: `${verb} ${suffix}`, status: 404 });
      }
      await expect(acmeDevice()).resolves.toMatchObject({ name: "acme-db-1", environmentId: prod });
    });

    it("cannot touch its access route — accept, confirm, reset, trust, revoke or re-point it", async () => {
      for (const [action, body] of [["accept-identity", { fingerprint: "AAAAC3NzaC1lZDI1NTE5AAAAIOutsiderKeyOutsiderKeyOutsiderKeyOutsider" }], ["confirm-host-identity", { fingerprint: "x".repeat(40) }], ["forget-host-identity", {}], ["trust", { days: 7 }], ["revoke", {}], ["credential", { credentialId: inTheirs.credential }]] as const) {
        for (const device of [inProd.device, inTheirs.device]) {
          // Their own device with acme's route id, and acme's device outright: neither reaches acme's route.
          const response = await call("POST", through(`/devices/${device}/routes/${inProd.route}/${action}`), people.outsider, body);
          expect({ action, device, status: response.status }).toEqual({ action, device, status: 404 });
        }
      }
      const route = await prisma.infraAccessRoute.findUniqueOrThrow({ where: { id: inProd.route } });
      expect(route).toMatchObject({ credentialId: inProd.credential, hostKeyFingerprint: null, hostKeyAcceptedBy: null });
    });

    it("cannot take another organization's credential: not onto its own route, not by deleting it, not by enrolling one onto a device it does not own", async () => {
      const steal = await call("POST", through(`/devices/${inTheirs.device}/routes/${inTheirs.route}/credential`), people.outsider, { credentialId: inProd.credential });
      expect(steal.status).toBe(404);
      await expect(prisma.infraAccessRoute.findUniqueOrThrow({ where: { id: inTheirs.route } })).resolves.toMatchObject({ credentialId: inTheirs.credential });

      expect((await call("DELETE", through(`/credentials/${inProd.credential}`), people.outsider)).status).toBe(404);
      await expect(prisma.infraCredential.count({ where: { id: inProd.credential } })).resolves.toBe(1);

      const plant = await call("POST", through("/credentials"), people.outsider, { label: "planted", protocol: "SSH", deviceId: inProd.device, payload: { username: "root", password: "planted" } });
      expect(plant.status).toBe(400);
      await expect(prisma.infraCredential.count({ where: { deviceId: inProd.device } })).resolves.toBe(1);

      const list = await call("GET", through("/credentials"), people.outsider);
      expect(list.text).not.toContain("acme-db-1 key");
    });

    it("cannot see or decide what is waiting for approval elsewhere, nor read someone else's conversation", async () => {
      expect((await call("GET", through(`/ai/pending-actions/${inProd.pending}`), people.outsider)).status).toBe(404);
      for (const decision of ["approve", "reject"]) expect((await call("POST", through(`/ai/pending-actions/${inProd.pending}/${decision}`), people.outsider)).status).toBe(404);
      await expect(prisma.aiPendingAction.findUniqueOrThrow({ where: { id: inProd.pending } })).resolves.toMatchObject({ status: "PENDING", decidedBy: null });
      expect((await call("GET", through(`/ai/conversations/${inProd.conversation}`), people.outsider)).status).toBe(404);
      expect((await call("DELETE", through(`/ai/conversations/${inProd.conversation}`), people.outsider)).status).toBe(404);
      // Within one organization too: a conversation is its author's.
      expect((await call("GET", env(prod, `/ai/conversations/${inProd.conversation}`), people.admin)).status).toBe(404);
    });

    it("cannot adopt another organization's device as a parent, or grant its people access", async () => {
      const child = await call("POST", through("/devices"), people.outsider, { name: "child", category: "VIRTUAL_MACHINE", parentDeviceId: inProd.device });
      expect(child.status).toBe(400);
      const grant = await call("PUT", through(`/access/${userIds.operator}`), people.outsider, { role: "ADMIN" });
      expect(grant.status).toBe(404); // not a member of that organization
      await expect(prisma.infraEnvironmentGrant.count({ where: { environmentId: theirs } })).resolves.toBe(0);
    });

    it("the same holds between two environments of one organization: an operator in prod reaches nothing in lab through prod", async () => {
      for (const [verb, suffix, body] of [["GET", `/devices/${inProd.labDevice}`, undefined], ["PATCH", `/devices/${inProd.labDevice}`, { name: "moved" }], ["DELETE", `/devices/${inProd.labDevice}`, undefined], ["POST", `/devices/${inProd.labDevice}/check-health`, {}], ["GET", `/devices/${inProd.labDevice}/metrics`, undefined]] as const) {
        expect({ attempt: `${verb} ${suffix}`, status: (await call(verb, env(prod, suffix), people.operator, body)).status }).toEqual({ attempt: `${verb} ${suffix}`, status: 404 });
      }
      await expect(prisma.infraDevice.findUniqueOrThrow({ where: { id: inProd.labDevice } })).resolves.toMatchObject({ name: "acme-lab-1" });
    });
  });

  // ---------------------------------------------------------------------

  // ---------------------------------------------------------------------
  describe("the map people arrange: connections drawn by hand, and where devices are put (ADR 0017)", () => {
    const program: Headers = { Authorization: `Bearer ${SHARED_TOKEN}` };
    const made: string[] = [];
    let gateway: string;
    let coreSwitch: string;
    let server: string;
    let guest: string;
    type Edge = { id: string; from: string; to: string; type: string; kind: string };
    const topology = async (headers: Headers, environmentId = prod) => (await call("GET", env(environmentId, "/topology"), headers)).json as unknown as { edges: Edge[]; layout: { positions: Record<string, { x: number; y: number }> } };
    const link = (headers: Headers, fromDeviceId: string, toDeviceId: string, environmentId = prod) => call("POST", env(environmentId, "/topology/links"), headers, { fromDeviceId, toDeviceId });
    const place = (headers: Headers, positions: unknown, environmentId = prod) => call("PATCH", env(environmentId, "/topology/layout"), headers, { positions });

    beforeAll(async () => {
      const device = async (name: string) => {
        const created = await call("POST", env(prod, "/devices"), people.operator, { name, category: "SERVER" });
        expect(created.status).toBe(201);
        made.push(String(created.json.id));
        return String(created.json.id);
      };
      gateway = await device("map-gateway");
      coreSwitch = await device("map-switch");
      server = await device("map-server");
      guest = await device("map-guest");
    });

    afterAll(async () => {
      for (const id of made) await call("DELETE", env(prod, `/devices/${id}`), people.owner);
      await call("DELETE", env(prod, "/topology/layout"), people.owner);
    });

    it("an operator draws a connection: it is kept as drawn by a person, and everyone who can see the environment sees it — a program too", async () => {
      const drawn = await link(people.operator, gateway, coreSwitch);
      expect(drawn.status).toBe(201);
      expect(drawn.json).toEqual({ id: expect.any(String), from: gateway, to: coreSwitch, type: "CONNECTED_TO", kind: "MANUAL" });

      for (const reader of [people.viewer, people.admin, program]) {
        // The kind says where it came from. Who drew it is in the audit log, not handed to whoever reads the map.
        expect((await topology(reader)).edges).toContainEqual({ id: drawn.json.id, from: gateway, to: coreSwitch, type: "CONNECTED_TO", kind: "MANUAL" });
      }
      expect(await prisma.infraRelationship.findUnique({ where: { id: String(drawn.json.id) } })).toMatchObject({ environmentId: prod, kind: "MANUAL", createdBy: `user:${userIds.operator}` });
      const record = (await call("GET", env(prod, "/audit-log"), people.operator)).json as unknown as { action: string; actor: string; targetId: string }[];
      expect(record).toContainEqual(expect.objectContaining({ action: "topology.link.create", actor: `user:${userIds.operator}`, targetId: drawn.json.id }));
    });

    it("a viewer changes nothing on the map, and no program does either — whatever it was allowed to propose", async () => {
      const existing = (await topology(people.viewer)).edges.find((edge) => edge.kind === "MANUAL")!;
      for (const refused of [people.viewer, program]) {
        expect((await link(refused, coreSwitch, server)).status).toBe(403);
        expect((await place(refused, { [gateway]: { x: 1, y: 2 } })).status).toBe(403);
        expect((await call("DELETE", env(prod, `/topology/links/${existing.id}`), refused)).status).toBe(403);
        expect((await call("DELETE", env(prod, "/topology/layout"), refused)).status).toBe(403);
      }
      // A program is told why: this is something a person does. It is not offered a proposal instead.
      expect((await link(program, coreSwitch, server)).json).toMatchObject({ message: expect.stringMatching(/has to be done by a person/) });
      const after = await topology(people.viewer);
      expect(after.edges.filter((edge) => edge.kind === "MANUAL")).toEqual([existing]);
      expect(after.layout.positions).toEqual({});
    });

    it("refuses a connection to itself, a second one between the same two, one that would loop, and a device from somewhere else", async () => {
      expect((await link(people.operator, gateway, gateway)).status).toBe(400);
      expect((await link(people.operator, gateway, coreSwitch)).status).toBe(409);
      expect((await link(people.admin, coreSwitch, gateway)).status).toBe(409);

      expect((await link(people.operator, coreSwitch, server)).status).toBe(201);
      // gateway → switch → server. server → gateway would make the gateway hang off itself.
      const loop = await link(people.operator, server, gateway);
      expect(loop.status).toBe(409);
      expect(loop.json).toMatchObject({ message: expect.stringMatching(/already hangs off/) });

      // Another environment of the same organization, another organization's, and one that does not exist: all "not found".
      for (const foreign of [inProd.labDevice, inTheirs.device, "no-such-device"]) {
        expect((await link(people.owner, gateway, foreign)).status).toBe(404);
        expect((await link(people.owner, foreign, gateway)).status).toBe(404);
      }
      // Nothing but the two devices is accepted: a caller does not get to say what kind of relationship it is.
      expect((await call("POST", env(prod, "/topology/links"), people.operator, { fromDeviceId: gateway, toDeviceId: guest, kind: "VERIFIED" })).status).toBe(400);
      expect((await topology(people.viewer)).edges.filter((edge) => edge.kind !== "MANUAL")).toEqual([]);
    });

    it("only what a person drew can be removed by a person — and only through its own environment", async () => {
      // What a hypervisor would have reported: recorded by TRACE, not by anyone's hand.
      const reported = await prisma.infraRelationship.create({ data: { environmentId: prod, fromDeviceId: server, toDeviceId: guest, type: "HOSTS", kind: "VERIFIED" } });
      const refused = await call("DELETE", env(prod, `/topology/links/${reported.id}`), people.admin);
      expect(refused.status).toBe(409);
      expect(refused.json).toMatchObject({ message: expect.stringMatching(/recorded by TRACE/) });
      expect(await prisma.infraRelationship.count({ where: { id: reported.id } })).toBe(1);

      const drawn = (await topology(people.viewer)).edges.find((edge) => edge.from === coreSwitch && edge.to === server)!;
      expect((await call("DELETE", env(lab, `/topology/links/${drawn.id}`), people.owner)).status).toBe(404);
      expect((await call("DELETE", env(theirs, `/topology/links/${drawn.id}`), people.outsider)).status).toBe(404);
      expect((await call("DELETE", env(prod, `/topology/links/${drawn.id}`), people.operator)).status).toBe(204);
      expect((await call("DELETE", env(prod, `/topology/links/${drawn.id}`), people.operator)).status).toBe(404);

      expect((await topology(people.viewer)).edges.map((edge) => `${edge.type} ${edge.kind}`).sort()).toEqual(["CONNECTED_TO MANUAL", "HOSTS VERIFIED"]);
      const record = (await call("GET", env(prod, "/audit-log"), people.operator)).json as unknown as { action: string; targetId: string }[];
      expect(record).toContainEqual(expect.objectContaining({ action: "topology.link.delete", targetId: drawn.id }));
    });

    it("keeps where devices are put: merged across people, in whole numbers, and only for devices of this environment", async () => {
      expect((await place(people.operator, { [gateway]: { x: 10.6, y: -5.2 } })).json).toEqual({ positions: { [gateway]: { x: 11, y: -5 } } });
      expect((await place(people.admin, { [coreSwitch]: { x: 300, y: 40 } })).json).toEqual({ positions: { [gateway]: { x: 11, y: -5 }, [coreSwitch]: { x: 300, y: 40 } } });
      expect((await topology(people.viewer)).layout.positions).toEqual({ [gateway]: { x: 11, y: -5 }, [coreSwitch]: { x: 300, y: 40 } });
      expect(await prisma.infraTopologyLayout.findUnique({ where: { environmentId: prod } })).toMatchObject({ updatedBy: `user:${userIds.admin}` });

      // A device of another environment, or of nobody's: refused whole — the good half of the request is not kept either.
      expect((await place(people.owner, { [server]: { x: 1, y: 1 }, [inProd.labDevice]: { x: 2, y: 2 } })).status).toBe(404);
      expect((await place(people.owner, { [inTheirs.device]: { x: 2, y: 2 } })).status).toBe(404);
      for (const junk of [{ [gateway]: { x: "1", y: 2 } }, { [gateway]: { x: 1 } }, { [gateway]: { x: 1e9, y: 0 } }, {}, [], "left a bit"]) {
        expect((await place(people.operator, junk)).status).toBe(400);
      }
      expect((await topology(people.viewer)).layout.positions).toEqual({ [gateway]: { x: 11, y: -5 }, [coreSwitch]: { x: 300, y: 40 } });

      // null gives a device back to the automatic layout; the other environment's map is its own.
      expect((await place(people.operator, { [gateway]: null })).json).toEqual({ positions: { [coreSwitch]: { x: 300, y: 40 } } });
      expect((await topology(people.owner, lab)).layout.positions).toEqual({});
    });

    it("a device that is removed takes its connections and its place with it; reset forgets every place", async () => {
      expect((await place(people.operator, { [server]: { x: 7, y: 7 } })).status).toBe(200);
      expect((await call("DELETE", env(prod, `/devices/${server}`), people.operator)).status).toBeLessThan(300);
      const after = await topology(people.viewer);
      expect(after.edges.filter((edge) => edge.from === server || edge.to === server)).toEqual([]);
      expect(Object.keys(after.layout.positions)).toEqual([coreSwitch]);

      expect((await call("DELETE", env(prod, "/topology/layout"), people.operator)).status).toBe(204);
      expect((await topology(people.viewer)).layout.positions).toEqual({});
      expect(await prisma.infraTopologyLayout.count({ where: { environmentId: prod } })).toBe(0);
    });
  });

  describe("what each person sees", () => {
    it("lists only the environments someone can see", async () => {
      const visible = async (who: keyof typeof people) => ((await call("GET", "/infra/environments", people[who])).json as unknown as { slug: string }[]).map((environment) => environment.slug).sort();
      await expect(visible("owner")).resolves.toEqual(["lab", "prod"]);
      await expect(visible("admin")).resolves.toEqual(["lab", "prod"]);
      await expect(visible("operator")).resolves.toEqual(["prod"]);
      await expect(visible("viewer")).resolves.toEqual(["prod"]);
      await expect(visible("nobody")).resolves.toEqual([]);
      await expect(visible("outsider")).resolves.toEqual(["theirs"]);
      const shared = ((await call("GET", "/infra/environments", { Authorization: `Bearer ${SHARED_TOKEN}` })).json as unknown as { slug: string }[]).map((environment) => environment.slug).sort();
      expect(shared).toEqual(["lab", "prod", "theirs"]); // the shared token reaches everything, as it always did
    });

    it("tells each person what they may do in an environment — the interface's guide, not the enforcement", async () => {
      const mine = async (who: keyof typeof people) => (await call("GET", env(prod, "/access/mine"), people[who])).json;
      await expect(mine("viewer")).resolves.toMatchObject({ role: "VIEWER", permissions: ["environment.read"] });
      await expect(mine("operator")).resolves.toMatchObject({ role: "OPERATOR", permissions: expect.arrayContaining(["command.execute", "approval.decide"]) });
      await expect(mine("owner")).resolves.toMatchObject({ role: "ADMIN", permissions: expect.arrayContaining(["credential.manage", "environment.manage"]) });
    });

    it("only an owner or admin creates an environment, and only in their own organization", async () => {
      expect((await call("POST", "/infra/environments", people.operator, { name: "Mine", slug: "mine" })).status).toBe(400);
      expect((await call("POST", "/infra/environments", people.operator, { name: "Mine", slug: "mine", organizationId: acme })).status).toBe(403);
      expect((await call("POST", "/infra/environments", people.outsider, { name: "Planted", slug: "planted", organizationId: acme })).status).toBe(404);
      await expect(prisma.infraEnvironment.count({ where: { organizationId: acme } })).resolves.toBe(2);
    });

    it("installation settings take an owner or admin", async () => {
      expect((await call("POST", "/infra/ai/settings/model", people.operator, { modelId: "x" })).status).toBe(403);
      expect((await call("DELETE", "/infra/ai/settings/api-key", people.viewer)).status).toBe(403);
      expect((await call("DELETE", "/infra/ai/settings/api-key", people.admin)).status).toBe(200);
    });
  });

  // ---------------------------------------------------------------------

  describe("approving what a program proposed", () => {
    const shared = { Authorization: `Bearer ${SHARED_TOKEN}` };
    const decide = (pendingActionId: string, who: keyof typeof people, decision = "approve") => call("POST", env(prod, `/ai/pending-actions/${pendingActionId}/${decision}`), people[who]);
    const statusOf = async (pendingActionId: string) => (await prisma.aiPendingAction.findUniqueOrThrow({ where: { id: pendingActionId } })).status;

    it("a viewer cannot see what is waiting, and cannot decide it", async () => {
      expect((await call("GET", env(prod, "/ai/pending-actions"), people.viewer)).status).toBe(403);
      expect((await decide(inProd.pending, "viewer")).status).toBe(403);
      expect((await decide(inProd.pending, "viewer", "reject")).status).toBe(403);
      await expect(statusOf(inProd.pending)).resolves.toBe("PENDING");
    });

    it("an operator approves what an operator could have done directly", async () => {
      const response = await decide(inProd.pending, "operator");
      expect(response.status).toBe(201);
      expect(response.json).toMatchObject({ status: "executed", isError: false });
      await expect(prisma.infraDevice.findUniqueOrThrow({ where: { id: inProd.device } })).resolves.toMatchObject({ tags: ["proposed-by-a-program"] });
      await expect(prisma.aiPendingAction.findUniqueOrThrow({ where: { id: inProd.pending } })).resolves.toMatchObject({ status: "APPROVED", decidedBy: `user:${userIds.operator}` });
    });

    it("an approval cannot lend what the approver does not have: an operator cannot approve opening a credential window — and the request stays for someone who can", async () => {
      const proposed = await call("POST", env(prod, `/devices/${inProd.device}/credential-enrollment-sessions`), shared, { protocol: "SSH", label: "rotated key" });
      expect(proposed.json).toMatchObject({ pending: true });
      const pendingActionId = String(proposed.json.pendingActionId);

      const refused = await decide(pendingActionId, "operator");
      expect(refused.status).toBe(403);
      expect(String(refused.json.message)).toMatch(/Admin role/);
      await expect(statusOf(pendingActionId)).resolves.toBe("PENDING");
      await expect(prisma.credentialEnrollmentSession.count({ where: { deviceId: inProd.device } })).resolves.toBe(0);

      expect((await decide(pendingActionId, "operator", "reject")).status).toBe(201); // saying no takes only the right to decide
      await expect(statusOf(pendingActionId)).resolves.toBe("REJECTED");
    });

    it("no program decides anything — neither the shared token nor a client of its own", async () => {
      const proposed = await call("PATCH", env(prod, `/devices/${inProd.device}`), shared, { tags: ["again"] });
      const pendingActionId = String(proposed.json.pendingActionId);
      const refused = await call("POST", env(prod, `/ai/pending-actions/${pendingActionId}/approve`), shared);
      expect(refused.status).toBe(403);
      await expect(statusOf(pendingActionId)).resolves.toBe("PENDING");
    });
  });

  // ---------------------------------------------------------------------

  describe("programs with their own token", () => {
    const create = async (body: Record<string, unknown>, who: Headers = people.owner) => call("POST", org(acme, "/clients"), who, body);
    const bearer = (token: unknown): Headers => ({ Authorization: `Bearer ${String(token)}` });

    it("is created by an owner or admin, shows its token once, and stores only a hash", async () => {
      expect((await create({ name: "x", environmentIds: [prod], capabilities: ["read"] }, people.operator)).status).toBe(403);
      const created = await create({ name: "Claude Code on the laptop", environmentIds: [prod], capabilities: ["read", "probe", "propose"] });
      expect(created.status).toBe(201);
      const token = String(created.json.token);
      expect(token).toMatch(/^trace_[A-Za-z0-9_-]{43}$/);

      const listed = await call("GET", org(acme, "/clients"), people.admin);
      expect(listed.text).not.toContain(token);
      expect(listed.json).toEqual([expect.objectContaining({ name: "Claude Code on the laptop", tokenPrefix: token.slice(0, 12), usable: true, capabilities: ["read", "probe", "propose"] })]);
      const row = await prisma.infraApiClient.findUniqueOrThrow({ where: { id: String(created.json.id) } });
      expect(row.tokenHash).toHaveLength(64);
      expect(JSON.stringify(row)).not.toContain(token);
    });

    it("refuses a client for an environment the organization does not own, a capability that does not exist, or none at all", async () => {
      expect((await create({ name: "x", environmentIds: [theirs], capabilities: ["read"] })).status).toBe(400);
      expect((await create({ name: "x", environmentIds: [prod], capabilities: ["admin"] })).status).toBe(400);
      expect((await create({ name: "x", environmentIds: [prod], capabilities: [] })).status).toBe(400);
      expect((await create({ name: "x", environmentIds: [], capabilities: ["read"] })).status).toBe(400);
    });

    it("reaches its own environments with its own capabilities, and is recorded under its own name", async () => {
      const reader = bearer((await create({ name: "dashboard", environmentIds: [prod], capabilities: ["read"] })).json.token);
      const agentCreated = await create({ name: "agent", environmentIds: [prod], capabilities: ["read", "history", "probe", "propose"] });
      const agent = bearer(agentCreated.json.token);

      expect((await call("GET", env(prod, "/devices"), reader)).status).toBe(200);
      expect((await call("GET", env(lab, "/devices"), reader)).status).toBe(404);
      expect((await call("GET", env(theirs, "/devices"), reader)).status).toBe(404);
      expect(((await call("GET", "/infra/environments", reader)).json as unknown as { slug: string }[]).map((environment) => environment.slug)).toEqual(["prod"]);
      expect((await call("GET", env(prod, "/audit-log"), reader)).status).toBe(403);
      expect((await call("GET", env(prod, "/audit-log"), agent)).status).toBe(200);
      expect((await call("POST", env(prod, "/console/exec"), reader, { deviceName: "acme-db-1", command: "id" })).status).toBe(403);
      expect((await call("POST", env(prod, `/devices/${inProd.device}/check-health`), reader)).status).toBe(403);
      expect((await call("GET", "/infra/auth/me", agent)).json).toMatchObject({ kind: "client", name: "agent", environmentIds: [prod] });

      const proposed = await call("PATCH", env(prod, `/devices/${inProd.device}`), agent, { tags: ["from-the-agent"] });
      expect(proposed.json).toMatchObject({ pending: true });
      const pending = await prisma.aiPendingAction.findUniqueOrThrow({ where: { id: String(proposed.json.pendingActionId) } });
      expect(pending.requestedBy).toBe(`client:${String(agentCreated.json.id)}`); // which program, not just "a program"
      expect((await call("POST", env(prod, `/ai/pending-actions/${pending.id}/approve`), agent)).status).toBe(403);
    });

    it("has no standing in the organization: it cannot see members, make another client, or change anything for people", async () => {
      const agent = bearer((await create({ name: "curious", environmentIds: [prod], capabilities: ["read", "history", "probe", "propose"] })).json.token);
      expect((await call("GET", org(acme, "/members"), agent)).status).toBe(403);
      expect((await call("GET", org(acme), agent)).status).toBe(403);
      expect((await call("POST", org(acme, "/clients"), agent, { name: "child", environmentIds: [prod], capabilities: ["read"] })).status).toBe(403);
      expect((await call("POST", env(prod, "/credentials"), agent, { label: "x", protocol: "SSH", payload: {} })).status).toBe(403);
      expect((await call("GET", "/infra/organizations", agent)).json).toEqual([]);
    });

    it("stops working the moment it is revoked, and when it expires", async () => {
      const created = await create({ name: "short-lived", environmentIds: [prod], capabilities: ["read"], expiresInDays: 1 });
      const headers = bearer(created.json.token);
      expect((await call("GET", env(prod, "/devices"), headers)).status).toBe(200);

      await prisma.infraApiClient.update({ where: { id: String(created.json.id) }, data: { expiresAt: new Date(Date.now() - 1000) } });
      expect((await call("GET", env(prod, "/devices"), headers)).status).toBe(401);
      await prisma.infraApiClient.update({ where: { id: String(created.json.id) }, data: { expiresAt: null } });
      expect((await call("GET", env(prod, "/devices"), headers)).status).toBe(200);

      expect((await call("DELETE", org(acme, `/clients/${String(created.json.id)}`), people.outsider)).status).toBe(404); // not theirs to revoke
      expect((await call("DELETE", org(acme, `/clients/${String(created.json.id)}`), people.admin)).status).toBe(204);
      expect((await call("GET", env(prod, "/devices"), headers)).status).toBe(401);
      expect((await call("GET", env(prod, "/devices"), bearer("trace_" + "A".repeat(43)))).status).toBe(401); // a token never issued
    });
  });

  describe("connections for MCP clients: a setup code, never a token in anyone's hands", () => {
    const connect = async (body: Record<string, unknown>, who: Headers = people.owner) => call("POST", org(acme, "/mcp-connections"), who, body);
    const bearer = (token: unknown): Headers => ({ Authorization: `Bearer ${String(token)}` });
    const enroll = (code: unknown, bridgeVersion = "0.11.0") => call("POST", "/infra/mcp/enroll", {}, { code, bridgeVersion });
    const codeOf = (response: { json: Record<string, unknown> }) => String(response.json.code);

    it("is made by someone who administers the organization — and by nobody else, least of all a program", async () => {
      const body = { name: "Claude Desktop", clientType: "claude-desktop", environmentIds: [prod] };
      expect((await connect(body, people.operator)).status).toBe(403);
      expect((await connect(body, people.viewer)).status).toBe(403);
      expect((await connect(body, people.outsider)).status).toBe(404);
      expect((await connect(body, {})).status).toBe(401);
      const created = await connect(body, people.admin);
      expect(created.status).toBe(201);
      const program = bearer((await enroll(created.json.setupCode)).json.token);
      expect((await connect(body, program)).status).toBe(403);
      expect((await call("GET", org(acme, "/mcp-connections"), program)).status).toBe(403);
      expect((await call("POST", org(acme, `/mcp-connections/${String((created.json.connection as { id: string }).id)}/setup-code`), program)).status).toBe(403);
    });

    it("answers with a setup code and stores only its hash; the token goes to whoever exchanges it, once", async () => {
      const created = await connect({ name: "Claude Desktop on the laptop", clientType: "claude-desktop", environmentIds: [prod] });
      const setupCode = String(created.json.setupCode);
      expect(setupCode).toMatch(/^tsc_[A-Za-z0-9_-]{43}$/);
      expect(created.text).not.toMatch(/trace_[A-Za-z0-9_-]{20,}/);
      expect(created.json.connection).toMatchObject({ kind: "mcp", state: "waiting", capabilities: ["read"] });
      const id = String((created.json.connection as { id: string }).id);
      const before = await prisma.infraApiClient.findUniqueOrThrow({ where: { id } });
      expect(JSON.stringify(before)).not.toContain(setupCode);

      // A setup code is not a token: it opens nothing but the exchange.
      expect((await call("GET", env(prod, "/devices"), bearer(setupCode))).status).toBe(401);

      const enrolled = await enroll(setupCode);
      expect(enrolled.status).toBe(200);
      const token = String(enrolled.json.token);
      expect(enrolled.json.connection).toMatchObject({ name: "Claude Desktop on the laptop", capabilities: ["read"] });
      expect((await call("GET", env(prod, "/devices"), bearer(token))).status).toBe(200);
      const after = await prisma.infraApiClient.findUniqueOrThrow({ where: { id } });
      expect(after.setupCodeHash).toBeNull();
      expect(JSON.stringify(after)).not.toContain(token);
      expect(after.expiresAt!.getTime()).toBeGreaterThan(Date.now() + 89 * 24 * 60 * 60 * 1000);

      // Once. And the listing a person sees never has the token in it.
      expect((await enroll(setupCode)).status).toBe(410);
      const listed = await call("GET", org(acme, "/mcp-connections"), people.admin);
      expect(listed.text).not.toContain(token);
      expect(listed.json).toEqual(expect.arrayContaining([expect.objectContaining({ id, state: "connected", lastSeenVersion: "0.11.0" })]));
    });

    it("refuses a code that was never issued, one that has run out, and one for another organization's environment", async () => {
      expect((await enroll("tsc_" + "A".repeat(43))).status).toBe(410);
      expect((await enroll("x".repeat(30))).status).toBe(410);
      const created = await connect({ name: "slow", clientType: "other", environmentIds: [prod] });
      await prisma.infraApiClient.update({ where: { id: String((created.json.connection as { id: string }).id) }, data: { setupCodeExpiresAt: new Date(Date.now() - 1000) } });
      expect((await enroll(created.json.setupCode)).status).toBe(410);
      expect((await connect({ name: "x", clientType: "other", environmentIds: [theirs] })).status).toBe(400);
      expect((await connect({ name: "x", clientType: "browser-extension", environmentIds: [prod] })).status).toBe(400);
    });

    it("a read-only connection reads what it was given and can change nothing — in this environment or any other", async () => {
      const created = await connect({ name: "reader", clientType: "claude-code", environmentIds: [prod] });
      const reader = bearer((await enroll(created.json.setupCode)).json.token);

      // What Claude asks for first: environments, inventory, topology, health, capabilities.
      expect(((await call("GET", "/infra/environments", reader)).json as unknown as { slug: string }[]).map((environment) => environment.slug)).toEqual(["prod"]);
      expect((await call("GET", env(prod, "/devices"), reader)).status).toBe(200);
      expect((await call("GET", env(prod, "/topology"), reader)).status).toBe(200);
      expect((await call("GET", env(prod, `/devices/${inProd.device}`), reader)).status).toBe(200);

      // Another environment of the same organization, and another organization's: not there, as far as it can tell.
      expect((await call("GET", env(lab, "/devices"), reader)).status).toBe(404);
      expect((await call("GET", env(theirs, "/devices"), reader)).status).toBe(404);

      // Nothing that changes anything, runs anything, or even looks at a device by signing in.
      expect((await call("PATCH", env(prod, `/devices/${inProd.device}`), reader, { tags: ["x"] })).status).toBe(403);
      expect((await call("POST", env(prod, "/console/exec"), reader, { deviceName: "acme-db-1", command: "id" })).status).toBe(403);
      expect((await call("POST", env(prod, `/devices/${inProd.device}/check-health`), reader)).status).toBe(403);
      expect((await call("POST", env(prod, "/discovery/scan"), reader, {})).status).toBe(403);
      expect((await call("GET", env(prod, "/audit-log"), reader)).status).toBe(403);
      expect((await call("GET", env(prod, "/credentials"), reader)).status).toBe(403);
    });

    it("a connection allowed to propose still cannot act: what it asks for waits for a person, and it cannot be that person", async () => {
      const created = await connect({ name: "agent", clientType: "claude-desktop", environmentIds: [prod], capabilities: ["read", "history", "probe", "propose"] });
      const id = String((created.json.connection as { id: string }).id);
      const agent = bearer((await enroll(created.json.setupCode)).json.token);
      const proposed = await call("PATCH", env(prod, `/devices/${inProd.device}`), agent, { tags: ["from-the-agent"] });
      expect(proposed.json).toMatchObject({ pending: true });
      const pending = await prisma.aiPendingAction.findUniqueOrThrow({ where: { id: String(proposed.json.pendingActionId) } });
      expect(pending.requestedBy).toBe(`client:${id}`);
      expect((await call("POST", env(prod, `/ai/pending-actions/${pending.id}/approve`), agent)).status).toBe(403);
      // The device is unchanged until someone who may decide does.
      expect((await prisma.infraDevice.findUniqueOrThrow({ where: { id: inProd.device } })).tags).not.toContain("from-the-agent");
    });

    it("answers a handshake with who the caller is and what it may reach, and says when its bridge is too old", async () => {
      const created = await connect({ name: "introduces itself", clientType: "claude-desktop", environmentIds: [prod] });
      const token = String((await enroll(created.json.setupCode)).json.token);
      const hello = await call("GET", "/infra/mcp/handshake", { ...bearer(token), "X-Trace-Bridge-Version": "0.11.0" });
      expect(hello.status).toBe(200);
      expect(hello.json).toMatchObject({ identity: { kind: "client", name: "introduces itself" }, scope: { capabilities: ["read"], readOnly: true }, bridge: { compatible: true } });
      expect((hello.json.scope as { environments: { id: string }[] }).environments.map((environment) => environment.id)).toEqual([prod]);
      expect(hello.text).not.toContain(token);
      const old = await call("GET", "/infra/mcp/handshake", { ...bearer(token), "X-Trace-Bridge-Version": "0.9.0" });
      expect(old.json.bridge).toMatchObject({ compatible: false });
      expect((await call("GET", "/infra/mcp/handshake", {})).status).toBe(401);
    });

    it("connecting again replaces the token: the old one stops being recognized the moment the new one is issued, not before", async () => {
      const created = await connect({ name: "rotated", clientType: "claude-desktop", environmentIds: [prod] });
      const id = String((created.json.connection as { id: string }).id);
      const first = bearer((await enroll(created.json.setupCode)).json.token);
      expect((await call("POST", org(acme, `/mcp-connections/${id}/setup-code`), people.operator)).status).toBe(403);
      const again = await call("POST", org(acme, `/mcp-connections/${id}/setup-code`), people.admin);
      expect(again.status).toBe(201);
      expect((await call("GET", env(prod, "/devices"), first)).status).toBe(200); // still the connection's token, until the new code is used
      const second = bearer((await enroll(again.json.setupCode)).json.token);
      expect((await call("GET", env(prod, "/devices"), second)).status).toBe(200);
      const refused = await call("GET", env(prod, "/devices"), first);
      expect(refused.status).toBe(401);
      expect(codeOf(refused)).toBe("TOKEN_NOT_RECOGNIZED");
    });

    it("a revoked connection is refused and told so; one whose access ran out is told that; neither can be reconnected by its old code", async () => {
      const created = await connect({ name: "revoked", clientType: "claude-desktop", environmentIds: [prod] });
      const id = String((created.json.connection as { id: string }).id);
      const headers = bearer((await enroll(created.json.setupCode)).json.token);

      await prisma.infraApiClient.update({ where: { id }, data: { expiresAt: new Date(Date.now() - 1000) } });
      const expired = await call("GET", env(prod, "/devices"), headers);
      expect([expired.status, codeOf(expired)]).toEqual([401, "TOKEN_EXPIRED"]);
      await prisma.infraApiClient.update({ where: { id }, data: { expiresAt: null } });

      expect((await call("DELETE", org(acme, `/clients/${id}`), people.admin)).status).toBe(204);
      const revoked = await call("GET", env(prod, "/devices"), headers);
      expect([revoked.status, codeOf(revoked)]).toEqual([401, "TOKEN_REVOKED"]);
      expect((await call("POST", org(acme, `/mcp-connections/${id}/setup-code`), people.admin)).status).toBe(400);
      const none = await call("GET", env(prod, "/devices"), {});
      expect([none.status, codeOf(none)]).toEqual([401, "AUTH_REQUIRED"]);
    });

    it("deletes a connection that is no longer in use — and refuses one that still works, so deleting never takes access away by accident", async () => {
      const remove = (id: string, who: Headers = people.admin) => call("DELETE", org(acme, `/mcp-connections/${id}`), who);
      const idOf = (created: { json: Record<string, unknown> }) => String((created.json.connection as { id: string }).id);

      // Never connected: there is nothing to revoke. Deleting it takes its setup code with it.
      const unused = await connect({ name: "never used", clientType: "claude-desktop", environmentIds: [prod] });
      expect((await remove(idOf(unused), people.operator)).status).toBe(403);
      expect((await remove(idOf(unused), people.viewer)).status).toBe(403);
      expect((await remove(idOf(unused), people.outsider)).status).toBe(404);
      expect((await remove(idOf(unused), {})).status).toBe(401);
      expect((await remove(idOf(unused))).status).toBe(204);
      expect((await enroll(unused.json.setupCode)).status).toBe(410);

      // Working: refused, by people and by the connection itself. It goes on working.
      const live = await connect({ name: "in use", clientType: "claude-code", environmentIds: [prod] });
      const token = bearer((await enroll(live.json.setupCode)).json.token);
      expect((await remove(idOf(live), token)).status).toBe(403);
      const refused = await remove(idOf(live));
      expect(refused.status).toBe(409);
      expect(refused.text).toContain("Revoke it first");
      expect((await call("GET", env(prod, "/devices"), token)).status).toBe(200);

      // Revoked: now it can be deleted. Its token stays refused, and it is gone from the list.
      expect((await call("DELETE", org(acme, `/clients/${idOf(live)}`), people.admin)).status).toBe(204);
      expect((await remove(idOf(live))).status).toBe(204);
      expect((await remove(idOf(live))).status).toBe(404);
      expect((await call("GET", env(prod, "/devices"), token)).status).toBe(401);
      const listed = (await call("GET", org(acme, "/mcp-connections"), people.admin)).text;
      expect(listed).not.toContain(idOf(live));
      expect(listed).not.toContain(idOf(unused));

      // Expired counts as no longer in use.
      const lapsed = await connect({ name: "lapsed", clientType: "other", environmentIds: [prod] });
      await enroll(lapsed.json.setupCode);
      await prisma.infraApiClient.update({ where: { id: idOf(lapsed) }, data: { expiresAt: new Date(Date.now() - 1000) } });
      expect((await remove(idOf(lapsed))).status).toBe(204);

      // What it did, and that it was deleted and by whom, stays in the record.
      const record = await prisma.infraAuditLogEntry.findFirst({ where: { action: "mcp.connection.delete", targetId: idOf(live) } });
      expect(record).toMatchObject({ outcome: "success" });
      expect(JSON.stringify(record?.detail)).toContain("in use");
      // An API client that is not an MCP connection is not something this deletes.
      const script = await call("POST", org(acme, "/clients"), people.admin, { name: "a script", environmentIds: [prod], capabilities: ["read"] });
      expect((await remove(String(script.json.id))).status).toBe(404);
    });

    // The bridge is built by `npm run bundle --workspace packages/mcp-server` (the stack runner does it first).
    const builtBridge = nodePath.resolve(__dirname, "../../../../packages/mcp-server/dist/bundle/trace-mcp.cjs");
    const itWithBridge = existsSync(builtBridge) ? it : it.skip;

    itWithBridge("end to end: the bridge this API serves, connected by a setup code, speaks MCP to a real client and reads the real API — and cannot change it", async () => {
      const run = promisify(execFile);
      const work = mkdtempSync(nodePath.join(tmpdir(), "trace-mcp-stack-"));
      const node = process.execPath;

      // 1. The program a client runs comes from the API itself, and is what its stated digest says it is.
      const served = await fetch(`${origin}/infra/mcp/bridge.cjs`);
      const body = Buffer.from(await served.arrayBuffer());
      expect(served.status).toBe(200);
      expect(served.headers.get("x-trace-bridge-sha256")).toBe(createHash("sha256").update(body).digest("hex"));
      const downloaded = nodePath.join(work, "trace-mcp.cjs");
      writeFileSync(downloaded, body);

      // 2. A person who administers the organization makes a connection; the bridge exchanges the setup code.
      const created = await connect({ name: "stack test", clientType: "other", environmentIds: [prod] });
      const dir = nodePath.join(work, "connection");
      // A failed child's own words are what explains a failure here, so they are what the test fails with.
      const said = (error: { stdout?: string; stderr?: string; message: string }) => new Error(`${error.message}\n${error.stdout ?? ""}${error.stderr ?? ""}`);
      const connected = await run(node, [downloaded, "connect", "--url", origin, "--client", "none", "--dir", dir], { env: { ...process.env, TRACE_SETUP_CODE: String(created.json.setupCode) } }).catch((error: { message: string }) => {
        throw said(error);
      });
      expect(connected.stdout).toContain('as "stack test"');
      expect(connected.stdout).toContain("ok    Read: it can see 1 environment");
      expect(statSync(nodePath.join(dir, "token")).mode & 0o777).toBe(0o600);
      const token = readFileSync(nodePath.join(dir, "token"), "utf8").trim();
      expect(connected.stdout + connected.stderr).not.toContain(token);
      expect(readFileSync(nodePath.join(dir, "connection.json"), "utf8")).not.toContain(token);

      // 3. A real MCP client starts it the way a client's configuration would, and asks what Claude asks first.
      const config = nodePath.join(work, "client-config.json");
      writeFileSync(config, JSON.stringify({ mcpServers: { trace: { command: node, args: [nodePath.join(dir, "trace-mcp.cjs"), "serve", "--dir", dir] } } }));
      const check = nodePath.resolve(__dirname, "../../../../packages/mcp-server/scripts/client-check.mjs");
      const ask = async (...calls: string[]) => JSON.parse((await run(node, [check, config, "trace", ...calls])).stdout) as { started: boolean; tools: string[]; calls: { tool: string; ok: boolean; text: string }[] };
      const args = (extra: Record<string, unknown> = {}) => JSON.stringify({ environmentId: prod, ...extra });
      const report = await ask(
        "trace_list_environments",
        `trace_list_devices ${args()}`,
        `trace_get_topology ${args()}`,
        `trace_get_device ${args({ deviceId: inProd.device })}`,
        `trace_get_capabilities ${args({ deviceId: inProd.device })}`,
        `trace_get_health ${args({ deviceId: inProd.device })}`,
        `trace_list_alerts ${args()}`,
        `trace_update_device ${args({ deviceId: inProd.device, tags: ["from-mcp"] })}`,
        `trace_execute_command ${args({ deviceName: inProd.deviceName, command: "id" })}`,
        `trace_list_devices ${JSON.stringify({ environmentId: lab })}`,
      );
      expect(report.started).toBe(true);
      expect(report.tools).toEqual(expect.arrayContaining(["trace_list_environments", "trace_list_devices", "trace_get_topology", "trace_get_health", "trace_list_alerts", "trace_get_capabilities"]));
      const answer = (tool: string, nth = 0) => report.calls.filter((entry) => entry.tool === tool)[nth];

      expect(answer("trace_list_environments").ok).toBe(true);
      expect((JSON.parse(answer("trace_list_environments").text) as { slug: string }[]).map((environment) => environment.slug)).toEqual(["prod"]);
      expect(answer("trace_list_devices").text).toContain(inProd.deviceName);
      expect(JSON.parse(answer("trace_get_topology").text)).toHaveProperty("nodes");
      expect(answer("trace_get_device").ok).toBe(true);
      expect(answer("trace_get_capabilities").ok).toBe(true);
      // Health and alerts are answered from what TRACE already knows, and say so: this connection may only read.
      expect(JSON.parse(answer("trace_get_health").text)).toMatchObject({ checkedNow: false });
      expect(JSON.parse(answer("trace_list_alerts").text)).toMatchObject({ alertingImplemented: false, recentAuditLog: { withheld: expect.any(String) } });
      // Changing something, running something, or reaching another environment: refused by the API, and said plainly.
      expect(answer("trace_update_device")).toMatchObject({ ok: false, text: expect.stringContaining("(403)") });
      expect(answer("trace_execute_command")).toMatchObject({ ok: false, text: expect.stringContaining("(403)") });
      expect(answer("trace_list_devices", 1)).toMatchObject({ ok: false, text: expect.stringContaining("(404)") });
      expect((await prisma.infraDevice.findUniqueOrThrow({ where: { id: inProd.device } })).tags).not.toContain("from-mcp");
      expect(JSON.stringify(report)).not.toContain(token);

      // 4. The same check a person runs when something is wrong says this connection works — and, once revoked, that it was revoked.
      expect((await run(node, [nodePath.join(dir, "trace-mcp.cjs"), "check", "--dir", dir])).stdout).toContain("This connection works.");
      expect((await call("DELETE", org(acme, `/clients/${String((created.json.connection as { id: string }).id)}`), people.admin)).status).toBe(204);
      const afterRevoke = await run(node, [nodePath.join(dir, "trace-mcp.cjs"), "check", "--dir", dir]).catch((error: { stdout: string }) => error);
      expect(afterRevoke.stdout).toContain("What is wrong (authentication): This connection was revoked in TRACE.");
      const refused = await ask("trace_list_environments");
      expect(refused.calls[0]).toMatchObject({ ok: false, text: expect.stringContaining("revoked") });
    });

    itWithBridge("the one command the interface shows, run as written: the installer and the bridge come from this API, the client's configuration is copied aside and gains one entry", async () => {
      const run = promisify(execFile);
      const home = mkdtempSync(nodePath.join(tmpdir(), "trace-mcp-home-"));
      // Where Claude Desktop keeps its configuration on this kind of computer, with another server already in it.
      const desktop = process.platform === "darwin" ? nodePath.join(home, "Library", "Application Support", "Claude") : nodePath.join(home, ".config", "Claude");
      mkdirSync(desktop, { recursive: true });
      const configPath = nodePath.join(desktop, "claude_desktop_config.json");
      const before = { mcpServers: { filesystem: { command: "npx", args: ["-y", "some-other-server"] } }, theme: "dark" };
      writeFileSync(configPath, JSON.stringify(before, null, 2));

      // The command is the server's own template, filled exactly as the Settings page fills it.
      const status = await call("GET", "/infra/mcp/status", people.admin);
      const statusFile = nodePath.join(home, "status.json");
      writeFileSync(statusFile, status.text);
      const created = await connect({ name: "From the command", clientType: "claude-desktop", environmentIds: [prod] });
      const fill = nodePath.resolve(__dirname, "../../../../packages/mcp-server/scripts/fill-command.mjs");
      const command = (await run(process.execPath, [fill, statusFile, origin, String(created.json.setupCode), "claude-desktop"])).stdout.trim();
      expect(command).toContain("/infra/mcp/install.sh");
      expect(command).not.toMatch(/(^|\s)(-k|--insecure)(\s|$)/);

      // Run in a home of its own, so nothing of the person running these tests is read or changed —
      // including through XDG_CONFIG_HOME, which says where Claude Desktop's configuration is on Linux.
      const ownHome = { ...process.env, HOME: home, XDG_CONFIG_HOME: nodePath.join(home, ".config") };
      const said = (error: { stdout?: string; stderr?: string; message: string }) => new Error(`${error.message}\n${error.stdout ?? ""}${error.stderr ?? ""}`);
      const ran = await run("sh", ["-c", command], { env: ownHome }).catch((error: { message: string }) => {
        throw said(error);
      });
      const id = String((created.json.connection as { id: string }).id);
      const dir = nodePath.join(home, ".trace", "mcp", new URL(origin).host.replace(":", "-"), id);
      expect(ran.stdout).toContain('as "From the command"');
      expect(ran.stdout).toContain("ok    Read: it can see 1 environment");
      expect(ran.stdout).toContain("Claude Desktop");

      // What it kept: the token, closed to everyone else, and the bridge exactly as this API serves it.
      expect(statSync(nodePath.join(dir, "token")).mode & 0o777).toBe(0o600);
      const token = readFileSync(nodePath.join(dir, "token"), "utf8").trim();
      expect(createHash("sha256").update(readFileSync(nodePath.join(dir, "trace-mcp.cjs"))).digest("hex")).toBe((status.json.bridge as { sha256: string }).sha256);

      // What it changed: one entry, with no secret in it; everything else as it was, and a copy of how it was.
      const after = JSON.parse(readFileSync(configPath, "utf8")) as { theme: string; mcpServers: Record<string, { command: string; args: string[]; env?: unknown }> };
      expect(after.theme).toBe("dark");
      expect(after.mcpServers.filesystem).toEqual(before.mcpServers.filesystem);
      expect(after.mcpServers.trace.args).toEqual([nodePath.join(dir, "trace-mcp.cjs"), "serve", "--dir", dir]);
      expect(after.mcpServers.trace.env).toBeUndefined();
      const copies = readdirSync(desktop).filter((name) => name.includes(".backup-"));
      expect(copies).toHaveLength(1);
      expect(JSON.parse(readFileSync(nodePath.join(desktop, copies[0]), "utf8"))).toEqual(before);
      for (const text of [ran.stdout, ran.stderr, readFileSync(configPath, "utf8"), readFileSync(nodePath.join(dir, "connection.json"), "utf8")]) expect(text).not.toContain(token);

      // And a real MCP client, given nothing but that configuration, reads the environment the connection was made for.
      const check = nodePath.resolve(__dirname, "../../../../packages/mcp-server/scripts/client-check.mjs");
      const report = JSON.parse((await run(process.execPath, [check, configPath, "trace", "trace_list_environments"])).stdout) as { started: boolean; calls: { ok: boolean; text: string }[] };
      expect(report.started).toBe(true);
      expect((JSON.parse(report.calls[0].text) as { slug: string }[]).map((environment) => environment.slug)).toEqual(["prod"]);
      expect((await call("GET", org(acme, "/mcp-connections"), people.admin)).text).toContain('"state":"connected"');

      // The setup code in that command is spent: running it again connects nothing, and says why.
      const again = await run("sh", ["-c", command], { env: ownHome }).catch((error: { stdout?: string; stderr?: string }) => error);
      expect(`${again.stdout ?? ""}${again.stderr ?? ""}`).toMatch(/already been used|no longer valid|expired/i);
      expect(readFileSync(nodePath.join(dir, "token"), "utf8").trim()).toBe(token);
    });

    it("hands out the bridge and the installer to anyone — they are open source and say nothing about this installation — with the digest of exactly what it sent", async () => {
      const manifest = await call("GET", "/infra/mcp/bridge.json", {});
      if (manifest.status === 503) return; // no bridge built on this machine: the deployment test covers the image, which always builds one
      expect(manifest.json).toMatchObject({ version: expect.stringMatching(/^\d+\.\d+\.\d+/), sha256: expect.stringMatching(/^[0-9a-f]{64}$/) });
      const installer = await call("GET", "/infra/mcp/install.sh", {});
      expect(installer.status).toBe(200);
      expect(installer.text).toMatch(/^#!\/bin\/sh/);
      expect(installer.text).not.toMatch(/(^|\s)(-k|--insecure)(\s|$)/m);
    });
  });

  // ---------------------------------------------------------------------

  describe("who belongs, and the rules that keep an organization its own", () => {
    it("shows members and what each may do where — to owners and admins only", async () => {
      expect((await call("GET", org(acme, "/members"), people.operator)).status).toBe(403);
      expect((await call("GET", org(acme, "/members"), people.outsider)).status).toBe(404);
      const members = (await call("GET", org(acme, "/members"), people.admin)).json as unknown as { email: string; role: string; environments: { name: string; role: string; implied: boolean }[] }[];
      const summary = Object.fromEntries(members.map((member) => [member.email, `${member.role}: ${member.environments.map((environment) => `${environment.name}=${environment.role}${environment.implied ? "*" : ""}`).join(",")}`]));
      expect(summary).toEqual({
        "owner@acme.test": "OWNER: Lab=ADMIN*,Production=ADMIN*", // stored in one spelling, however it was typed at setup
        "admin@acme.test": "ADMIN: Lab=ADMIN*,Production=ADMIN*",
        "operator@acme.test": "MEMBER: Production=OPERATOR",
        "viewer@acme.test": "MEMBER: Production=VIEWER",
        "nobody@acme.test": "MEMBER: ",
      });
    });

    it("an invitation works once, says nothing useful when it is wrong, and can be withdrawn or expire", async () => {
      const invited = await call("POST", org(acme, "/invites"), people.admin, { email: "Temp@Acme.test", role: "MEMBER", grants: [{ environmentId: lab, role: "VIEWER" }] });
      const token = String(invited.json.token);
      expect((await call("POST", "/infra/auth/invites/describe", {}, { token: token })).json).toEqual({ email: "temp@acme.test", organization: "Home", role: "MEMBER" });
      // The link is the only thing that carries the token: it is not in the list, and only its hash is stored.
      expect((await call("GET", org(acme, "/invites"), people.admin)).text).not.toContain(token);

      const accepted = await call("POST", "/infra/auth/invites/accept", {}, { token: token, password: PASSWORD });
      expect(accepted.status).toBe(201);
      const temp = sessionOf(accepted);
      expect((await call("GET", env(lab, "/devices"), temp)).status).toBe(200);
      expect((await call("GET", env(prod, "/devices"), temp)).status).toBe(404);

      const again = await call("POST", "/infra/auth/invites/accept", {}, { token: token, password: PASSWORD });
      const wrong = await call("POST", "/infra/auth/invites/accept", {}, { token: "x".repeat(43), password: PASSWORD });
      expect(again.status).toBe(410);
      expect(wrong.status).toBe(410);
      expect(again.json.message).toBe(wrong.json.message); // a used link and a guessed one are answered alike
      await expect(prisma.traceUser.count({ where: { email: "temp@acme.test" } })).resolves.toBe(1);

      const withdrawn = await call("POST", org(acme, "/invites"), people.admin, { email: "withdrawn@acme.test", role: "MEMBER" });
      expect((await call("DELETE", org(acme, `/invites/${String(withdrawn.json.inviteId)}`), people.admin)).status).toBe(204);
      expect((await call("POST", "/infra/auth/invites/accept", {}, { token: String(withdrawn.json.token), password: PASSWORD })).status).toBe(410);

      const stale = await call("POST", org(acme, "/invites"), people.admin, { email: "stale@acme.test", role: "MEMBER" });
      await prisma.traceInvite.update({ where: { id: String(stale.json.inviteId) }, data: { expiresAt: new Date(Date.now() - 1000) } });
      expect((await call("POST", "/infra/auth/invites/accept", {}, { token: String(stale.json.token), password: PASSWORD })).status).toBe(410);
      await expect(prisma.traceUser.count({ where: { email: { in: ["withdrawn@acme.test", "stale@acme.test"] } } })).resolves.toBe(0);

      expect((await call("POST", "/infra/auth/invites/accept", {}, { token: token, password: "short" })).status).toBe(400); // the invited person's password is held to the same rule
    });

    it("an invitation cannot name another organization's environment, and a second one replaces the first", async () => {
      expect((await call("POST", org(acme, "/invites"), people.admin, { email: "x@acme.test", role: "MEMBER", grants: [{ environmentId: theirs, role: "ADMIN" }] })).status).toBe(400);
      const first = await call("POST", org(acme, "/invites"), people.admin, { email: "twice@acme.test", role: "MEMBER" });
      const second = await call("POST", org(acme, "/invites"), people.admin, { email: "twice@acme.test", role: "MEMBER" });
      expect((await call("POST", "/infra/auth/invites/describe", {}, { token: String(first.json.token) })).status).toBe(410);
      expect((await call("POST", "/infra/auth/invites/describe", {}, { token: String(second.json.token) })).status).toBe(200);
      expect((await call("POST", org(acme, "/invites"), people.admin, { email: "operator@acme.test", role: "MEMBER" })).status).toBe(409); // already a member
    });

    it("only an owner hands out ownership, or changes or removes an owner", async () => {
      expect((await call("POST", org(acme, "/invites"), people.admin, { email: "second-owner@acme.test", role: "OWNER" })).status).toBe(403);
      expect((await call("PATCH", org(acme, `/members/${userIds.operator}`), people.admin, { role: "OWNER" })).status).toBe(403);
      expect((await call("PATCH", org(acme, `/members/${userIds.owner}`), people.admin, { role: "MEMBER" })).status).toBe(403);
      expect((await call("DELETE", org(acme, `/members/${userIds.owner}`), people.admin)).status).toBe(403);
      await expect(prisma.organizationMember.findFirstOrThrow({ where: { organizationId: acme, userId: userIds.owner } })).resolves.toMatchObject({ role: "OWNER" });
    });

    it("an organization always has an owner, and nobody changes their own standing", async () => {
      expect((await call("PATCH", org(acme, `/members/${userIds.owner}`), people.owner, { role: "ADMIN" })).status).toBe(400);
      expect((await call("DELETE", org(acme, `/members/${userIds.owner}`), people.owner)).status).toBe(400);
      expect((await call("PATCH", org(acme, `/members/${userIds.admin}`), people.admin, { role: "OWNER" })).status).toBe(400); // not even upward

      // With a second owner, the first can be demoted by the second — and then cannot be the last one removed.
      expect((await call("PATCH", org(acme, `/members/${userIds.admin}`), people.owner, { role: "OWNER" })).status).toBe(200);
      expect((await call("PATCH", org(acme, `/members/${userIds.owner}`), people.admin, { role: "ADMIN" })).status).toBe(200);
      expect((await call("DELETE", org(acme, `/members/${userIds.admin}`), people.owner)).status).toBe(403); // an admin now: cannot remove the owner
      // Put it back as it was.
      expect((await call("PATCH", org(acme, `/members/${userIds.owner}`), people.admin, { role: "OWNER" })).status).toBe(200);
      expect((await call("PATCH", org(acme, `/members/${userIds.admin}`), people.owner, { role: "ADMIN" })).status).toBe(200);
    });

    it("access in one environment is given and taken by its admins, to members of the organization only", async () => {
      expect((await call("PUT", env(lab, `/access/${userIds.viewer}`), people.operator, { role: "ADMIN" })).status).toBe(404); // the operator has no access to lab at all
      expect((await call("PUT", env(prod, `/access/${userIds.viewer}`), people.operator, { role: "ADMIN" })).status).toBe(403); // …and may not hand out access where they do
      expect((await call("PUT", env(prod, `/access/${userIds.operator}`), people.operator, { role: "ADMIN" })).status).toBe(403); // nor raise themselves
      expect((await call("PUT", env(prod, `/access/${userIds.outsider}`), people.owner, { role: "VIEWER" })).status).toBe(404); // not a member
      expect((await call("PUT", env(prod, `/access/${userIds.admin}`), people.owner, { role: "VIEWER" })).status).toBe(400); // an admin of the organization cannot be narrowed here

      expect((await call("PUT", env(lab, `/access/${userIds.viewer}`), people.admin, { role: "OPERATOR" })).status).toBe(200);
      expect((await call("POST", env(lab, "/discovery/scan"), people.viewer, {})).status).not.toBe(403);
      expect((await call("DELETE", env(lab, `/access/${userIds.viewer}`), people.admin)).status).toBe(204);
      expect((await call("GET", env(lab, "/devices"), people.viewer)).status).toBe(404);
    });

    it("removing someone ends their access on their very next request — their session is not what gave it", async () => {
      const leaving = await join("leaving@acme.test", "MEMBER", [{ environmentId: prod, role: "OPERATOR" }]);
      const leavingId = await idOf(leaving);
      expect((await call("GET", env(prod, "/devices"), leaving)).status).toBe(200);

      expect((await call("DELETE", org(acme, `/members/${leavingId}`), people.admin)).status).toBe(204);

      expect((await call("GET", "/infra/auth/me", leaving)).status).toBe(200); // still signed in
      expect((await call("GET", env(prod, "/devices"), leaving)).status).toBe(404); // and sees nothing
      expect((await call("GET", "/infra/environments", leaving)).json).toEqual([]);
      await expect(prisma.infraEnvironmentGrant.count({ where: { userId: leavingId } })).resolves.toBe(0);
      const trail = (await call("GET", org(acme, "/audit-log"), people.owner)).json as unknown as { action: string; targetId: string }[];
      expect(trail).toContainEqual(expect.objectContaining({ action: "organization.member.remove", targetId: leavingId }));
    });

    it("demoting an admin to a member takes away every environment they were not separately given", async () => {
      const promoted = await join("promoted@acme.test", "ADMIN");
      const promotedId = await idOf(promoted);
      expect((await call("POST", env(prod, "/devices"), promoted, { name: "made-by-an-admin", category: "SERVER" })).status).toBe(201);
      expect((await call("PATCH", org(acme, `/members/${promotedId}`), people.owner, { role: "MEMBER" })).status).toBe(200);
      expect((await call("GET", env(prod, "/devices"), promoted)).status).toBe(404);
    });
  });

  // ---------------------------------------------------------------------

  describe("signing in", () => {
    it("locks an address after five wrong passwords, whether or not it has an account, and the right password does not get through the lock", async () => {
      for (const email of ["viewer@acme.test", "no-such-person@acme.test"]) {
        for (let attempt = 0; attempt < 5; attempt++) expect((await call("POST", "/infra/auth/login", {}, { email, password: "wrong-password" })).status).toBe(401);
        const locked = await call("POST", "/infra/auth/login", {}, { email, password: PASSWORD });
        expect(locked.status).toBe(429);
        expect(locked.cookie).toBeNull();
      }
      // Someone else is not affected, and an account is found in any spelling.
      expect((await call("POST", "/infra/auth/login", {}, { email: "OPERATOR@acme.test", password: PASSWORD })).status).toBe(201);
    });

    it("a person changes their own password: the current one is asked for, the old one stops working, and their other sessions end", async () => {
      const here = await join("changer@acme.test", "MEMBER", [{ environmentId: prod, role: "VIEWER" }]);
      const elsewhere = sessionOf(await call("POST", "/infra/auth/login", {}, { email: "changer@acme.test", password: PASSWORD }));
      expect((await call("GET", "/infra/auth/me", elsewhere)).status).toBe(200);

      expect((await call("POST", "/infra/auth/password", here, { currentPassword: "not-my-password", newPassword: "a brand new password 9" })).status).toBe(401);
      expect((await call("POST", "/infra/auth/password", here, { currentPassword: PASSWORD, newPassword: "short" })).status).toBe(400);
      expect((await call("POST", "/infra/auth/password", {}, { currentPassword: PASSWORD, newPassword: "a brand new password 9" })).status).toBe(401); // not signed in
      expect((await call("POST", "/infra/auth/password", { Authorization: `Bearer ${SHARED_TOKEN}` }, { currentPassword: PASSWORD, newPassword: "a brand new password 9" })).status).toBe(403); // a program has no password
      expect((await call("POST", "/infra/auth/password", here, { currentPassword: PASSWORD, newPassword: "a brand new password 9" })).status).toBe(201);

      expect((await call("GET", "/infra/auth/me", here)).status).toBe(200); // this session stays
      expect((await call("GET", "/infra/auth/me", elsewhere)).status).toBe(401); // the other one is gone
      expect((await call("POST", "/infra/auth/login", {}, { email: "changer@acme.test", password: PASSWORD })).status).toBe(401);
      expect((await call("POST", "/infra/auth/login", {}, { email: "changer@acme.test", password: "a brand new password 9" })).status).toBe(201);
      const stored = await prisma.traceUser.findUniqueOrThrow({ where: { email: "changer@acme.test" } });
      expect(stored.passwordHash).not.toContain("a brand new password 9");
    });

    it("first-run setup cannot be used to add a second account", async () => {
      expect((await call("POST", "/infra/auth/setup", {}, { email: "intruder@acme.test", password: PASSWORD })).status).toBe(409);
    });
  });
});
