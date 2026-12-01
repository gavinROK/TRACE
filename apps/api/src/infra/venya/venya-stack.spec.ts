import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";
import { ValidationPipe, type INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { PrismaClient } from "@prisma/client";
import { PrismaService } from "../../prisma/prisma.service";
import { VenyaSessionRegistry } from "../connectors/venya/venya-session.registry";
import { CredentialsService } from "../credentials/credentials.service";
import { AccessRoutesService } from "../routes/access-routes.service";
import { InfraModule } from "../infra.module";

/**
 * FULL-STACK INTEGRATION — the real TRACE API (HTTP → guard → validation
 * → controllers → services → Prisma) on a real PostgreSQL database,
 * talking over real HTTP to venya's REAL server code.
 *
 * Started by test/venya-contract/run.sh. Skipped unless both
 * TRACE_STACK_DATABASE_URL and VENYA_CONTRACT_URL are set.
 *
 * What this proves: connect / sync / status / rotation-persistence /
 * restart / expiry / reconnect / disconnect, the AI-vs-human boundary,
 * and the approval gate — end to end, against real storage and a real
 * venya core.
 *
 * What it does NOT prove: anything that needs a venya executor (none
 * runs here), or a hardware-key login (the venya session is created
 * through venya's own SessionManager on a throwaway database).
 *
 * It creates and deletes data freely: the database name must end in
 * "_test", and the spec refuses to run otherwise.
 */
const DB_URL = process.env.TRACE_STACK_DATABASE_URL;
const VENYA_URL = process.env.VENYA_CONTRACT_URL;
const describeStack = DB_URL && VENYA_URL ? describe : describe.skip;

function fixture(...args: string[]): Record<string, unknown> {
  const out = execFileSync(process.env.VENYA_CONTRACT_PY as string, [process.env.VENYA_CONTRACT_HARNESS as string, "fixture", ...args], {
    cwd: process.env.VENYA_CONTRACT_SRC,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  return JSON.parse(out.trim().split("\n").pop() as string) as Record<string, unknown>;
}

/** Real Prisma on a real database. Where Prisma's native query engine
 * can't be installed, TRACE_STACK_PRISMA_CLIENT may point at a client
 * generated with `engineType = "client"` (same schema, same queries). */
function createPrisma(url: string): PrismaClient {
  const alternative = process.env.TRACE_STACK_PRISMA_CLIENT;
  if (!alternative) return new PrismaClient({ datasources: { db: { url } } });
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { PrismaClient: Alternative } = require(alternative) as { PrismaClient: new (options: unknown) => PrismaClient };
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { PrismaPg } = require("@prisma/adapter-pg") as { PrismaPg: new (options: { connectionString: string }) => unknown };
  return new Alternative({ adapter: new PrismaPg({ connectionString: url }) });
}

describeStack("TRACE ↔ venya, full stack (real API, real PostgreSQL, real venya server; no executor)", () => {
  jest.setTimeout(120_000);
  const MCP_TOKEN = "stack-mcp-service-token";
  const mcp = { Authorization: `Bearer ${MCP_TOKEN}` };
  let prisma: PrismaClient;
  let app: INestApplication;
  let origin: string;
  let human: Record<string, string>;
  let envId: string;

  const call = async (method: string, path: string, headers: Record<string, string> = {}, body?: unknown) => {
    const response = await fetch(`${origin}${path}`, {
      method,
      headers: { ...(body === undefined ? {} : { "Content-Type": "application/json" }), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    let json: unknown = undefined;
    try {
      json = text ? JSON.parse(text) : undefined;
    } catch {
      json = text;
    }
    return { status: response.status, json: json as Record<string, unknown>, text, cookie: response.headers.get("set-cookie") };
  };
  const venya = (suffix: string) => `/infra/environments/${envId}/venya${suffix}`;
  const newVenyaSession = (user = "alice") => {
    const created = fixture("session", user);
    return { id: String(created.session_id), token: String(created.access_token) };
  };
  const storedToken = async (): Promise<string> => {
    const credential = await app.get(CredentialsService).getDecryptedForEnvironment(envId, "VENYA_AGENT");
    return String(credential?.payload.accessToken);
  };
  const boot = async (): Promise<INestApplication> => {
    const moduleRef = await Test.createTestingModule({ imports: [InfraModule] }).overrideProvider(PrismaService).useValue(prisma).compile();
    const instance = moduleRef.createNestApplication();
    instance.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await instance.listen(0, "127.0.0.1");
    return instance;
  };

  beforeAll(async () => {
    if (!/_test(\?|$)/.test(new URL(DB_URL as string).pathname + (new URL(DB_URL as string).search ?? ""))) {
      throw new Error("TRACE_STACK_DATABASE_URL must name a throwaway database ending in _test");
    }
    process.env.TRACE_MASTER_KEY = randomBytes(32).toString("base64");
    process.env.TRACE_MCP_SERVICE_TOKEN = MCP_TOKEN;
    delete process.env.TRACE_MCP_READ_ONLY;

    prisma = createPrisma(DB_URL as string);
    await prisma.$executeRawUnsafe(
      `TRUNCATE TABLE "infra_command_runs", "ai_pending_actions", "infra_audit_log_entries", "infra_credentials", "infra_devices", "infra_environments", "trace_sessions", "trace_users" RESTART IDENTITY CASCADE`,
    );

    fixture("reset");
    fixture("user", "alice", "read-write");
    fixture("executor", "web-1", "online");
    fixture("executor", "db-1", "offline");
    fixture("executor", "old-1", "revoked");

    app = await boot();
    origin = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;

    const setup = await call("POST", "/infra/auth/setup", {}, { email: "operator@example.test", password: "correct horse battery staple 42" });
    expect(setup.status).toBeLessThan(300);
    human = { Cookie: String(setup.cookie).split(";")[0] };
    const environment = await call("POST", "/infra/environments", human, { name: "Stack test", slug: "stack-test" });
    expect(environment.status).toBeLessThan(300);
    envId = String(environment.json.id);
  });

  afterAll(async () => {
    await app?.close();
    await prisma?.$disconnect();
  });

  it("starts out not connected, and tells an unauthenticated caller nothing", async () => {
    expect((await call("GET", venya("/status"), human)).json).toEqual({ state: "not_connected" });
    expect((await call("GET", venya("/status"))).status).toBe(401);
  });

  it("refuses to connect to something that isn't a working venya session, and stores nothing", async () => {
    const dead = await call("POST", venya("/connect"), human, { serverUrl: VENYA_URL, accessToken: "never-issued-token" });
    expect(dead.status).toBe(409);
    expect(dead.json).toMatchObject({ code: "VENYA_SESSION_EXPIRED" });

    const plaintext = await call("POST", venya("/connect"), human, { serverUrl: "http://venya.example.test", accessToken: "x" });
    expect(plaintext.status).toBe(400);

    expect(await prisma.infraCredential.count()).toBe(0);
    expect(await prisma.infraDevice.count()).toBe(0);
  });

  it("connects, stores the session encrypted, and mirrors only venya's active executors — enrolling only the one that answers", async () => {
    const session = newVenyaSession();

    const connected = await call("POST", venya("/connect"), human, { serverUrl: VENYA_URL, accessToken: session.token });

    expect(connected.status).toBeLessThan(300);
    expect(connected.json).toMatchObject({ state: "active", inventory: { discovered: 3, imported: ["web-1", "db-1"], enrolled: ["web-1"], notOnline: ["db-1"] } });
    expect((connected.json.inventory as { skipped: unknown }).skipped).toEqual([{ executorId: "old-1", reason: "revoked" }]);
    expect(connected.text).not.toContain(session.token);

    // One environment-level row, ciphertext only.
    const rows = await prisma.infraCredential.findMany();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ protocol: "VENYA_AGENT", deviceId: null });
    expect(JSON.stringify(rows[0])).not.toContain(session.token);
    expect(await storedToken()).toBe(session.token);

    const devices = await prisma.infraDevice.findMany({ orderBy: { name: "asc" } });
    expect(devices.map((d) => [d.name, d.enrollmentStatus, d.onlineState, d.discoverySource])).toEqual([
      ["db-1", "DISCOVERED", "OFFLINE", "discovery:venya"],
      ["web-1", "ENROLLED", "ONLINE", "discovery:venya"],
    ]);

    // Nothing that left the API or entered the audit log carries the token.
    const audit = await prisma.infraAuditLogEntry.findMany();
    expect(audit.map((entry) => entry.action)).toEqual(expect.arrayContaining(["venya.session.connect", "venya.inventory.sync"]));
    expect(JSON.stringify(audit)).not.toContain(session.token);
    const listed = await call("GET", `/infra/environments/${envId}/credentials`, human);
    expect(listed.text).not.toContain(session.token);
  });

  it("reports status with each executor and its device — and never the token", async () => {
    const status = await call("GET", venya("/status"), human);

    expect(status.json.state).toBe("active");
    const executors = status.json.executors as Array<{ id: string; deviceId: string | null; status: string }>;
    expect(executors.map((e) => [e.id, e.status, e.deviceId !== null])).toEqual([
      ["web-1", "active", true],
      ["db-1", "active", true],
      ["old-1", "revoked", false],
    ]);
    expect(status.text).not.toContain(await storedToken());
  });

  it("holds the line between an AI/MCP client and a person", async () => {
    expect((await call("GET", venya("/status"), mcp)).status).toBe(200);
    expect((await call("GET", venya("/secrets"), mcp)).status).toBe(200);

    expect((await call("POST", venya("/connect"), mcp, { useLocalCliSession: true })).status).toBe(403);
    expect((await call("POST", venya("/sync"), mcp)).status).toBe(403);
    expect((await call("DELETE", venya("/session"), mcp)).status).toBe(403);
    expect(await prisma.infraCredential.count()).toBe(1);
  });

  it("will not let anyone hand-make a venya device, repoint one, or slip in a venya credential", async () => {
    const devices = `/infra/environments/${envId}/devices`;
    const web1 = await prisma.infraDevice.findFirstOrThrow({ where: { name: "web-1" } });

    const handMade = await call("POST", devices, human, { name: "lab-box", category: "PHYSICAL_SERVER", managementProtocols: ["VENYA_AGENT"], ipAddresses: ["web-1"] });
    expect(handMade.status).toBe(400);

    const ssh = await call("POST", devices, human, { name: "ssh-box", category: "PHYSICAL_SERVER", managementProtocols: ["SSH"], ipAddresses: ["10.0.0.9"] });
    expect(ssh.status).toBeLessThan(300);
    const converted = await call("PATCH", `${devices}/${String(ssh.json.id)}`, human, { managementProtocols: ["VENYA_AGENT"], ipAddresses: ["web-1"] });
    expect(converted.status).toBe(400);

    const repointed = await call("PATCH", `${devices}/${web1.id}`, human, { ipAddresses: ["db-1"] });
    expect(repointed.status).toBe(400);
    const renamed = await call("PATCH", `${devices}/${web1.id}`, human, { tags: ["venya", "edge"] });
    expect(renamed.status).toBeLessThan(300);

    const credential = await call("POST", `/infra/environments/${envId}/credentials`, human, {
      label: "sneaky",
      protocol: "VENYA_AGENT",
      payload: { serverUrl: "https://elsewhere.example.test", accessToken: "t" },
    });
    expect(credential.status).toBe(400);
    expect(await prisma.infraCredential.count()).toBe(1);
    expect((await prisma.infraDevice.findFirstOrThrow({ where: { name: "web-1" } })).ipAddresses).toEqual(["web-1"]);
  });

  it("queues an AI-proposed command for approval, and executes it exactly once when two approvals arrive together", async () => {
    const proposed = await call("POST", `/infra/environments/${envId}/console/exec`, mcp, { deviceName: "web-1", command: "/usr/bin/uname -a" });
    expect(proposed.json).toMatchObject({ pending: true });
    expect(await prisma.infraCommandRun.count()).toBe(0); // proposing ran nothing

    const pendingId = String(proposed.json.pendingActionId);
    const approve = `/infra/environments/${envId}/ai/pending-actions/${pendingId}/approve`;
    expect((await call("POST", approve, mcp)).status).toBeGreaterThanOrEqual(400); // an AI cannot approve its own action

    const outcomes = await Promise.all([call("POST", approve, human), call("POST", approve, human)]);

    expect(outcomes.map((outcome) => outcome.status < 300).sort()).toEqual([false, true]);
    const runs = await prisma.infraCommandRun.findMany();
    expect(runs).toHaveLength(1);
    // No executor exists behind "web-1": the run is recorded as a failure, with venya's reason — not as output.
    expect(runs[0]).toMatchObject({ targetLabel: "web-1", status: "FAILED", command: "/usr/bin/uname -a" });
    expect(runs[0].stderr).toMatch(/venya API error 5\d\d/);
  });

  it("binds a proposal for an executor to venya as the route — and refuses to let an AI propose a command that names secrets", async () => {
    const proposed = await call("POST", `/infra/environments/${envId}/console/exec`, mcp, { deviceName: "web-1", command: "/usr/bin/id" });
    const pending = await call("GET", `/infra/environments/${envId}/ai/pending-actions/${String(proposed.json.pendingActionId)}`, mcp);
    const [target] = (pending.json.binding as { targets: Record<string, unknown>[] }).targets;
    // Reached through venya, at the executor — and with the environment's venya session, not a device credential.
    expect(target).toMatchObject({ deviceName: "web-1", protocol: "VENYA_AGENT", provider: "VENYA", destination: "web-1", credentialScope: "environment" });
    expect(JSON.stringify(pending.json)).not.toContain(await storedToken());
    await call("POST", `/infra/environments/${envId}/ai/pending-actions/${String(proposed.json.pendingActionId)}/reject`, human);

    const before = await prisma.aiPendingAction.count();
    const secretBearing = await call("POST", `/infra/environments/${envId}/console/exec`, mcp, { deviceName: "web-1", command: "--secret db_password -- /usr/bin/env" });
    expect(secretBearing.status).toBe(400);
    expect(secretBearing.text).toContain("can only be written and run by a person");
    const group = await call("POST", `/infra/environments/${envId}/console/exec-group`, mcp, { deviceNames: ["web-1"], command: "--secret db_password -- /usr/bin/env" });
    expect(group.status).toBe(400);
    expect(await prisma.aiPendingAction.count()).toBe(before); // nothing was queued for anyone to approve
  });

  it("lets a person run a secret-bearing command, marks the run as such, and keeps none of its output", async () => {
    const result = await call("POST", `/infra/environments/${envId}/console/exec`, human, { deviceName: "web-1", command: "--secret db_password -- /usr/bin/env" });

    // No executor runs here, so venya refuses or fails the relay; what is being proven is how TRACE records it.
    expect(result.status).toBe(201);
    const row = await prisma.infraCommandRun.findUniqueOrThrow({ where: { id: String(result.json.id) } });
    expect(row).toMatchObject({ secretBearing: true, destination: "venya://web-1", stdout: null });
    expect(row.status).toBe("FAILED");
    const audit = await prisma.infraAuditLogEntry.findFirstOrThrow({ where: { action: "console.exec" }, orderBy: { createdAt: "desc" } });
    expect(audit.detail).toMatchObject({ secretKeys: ["db_password"], protocol: "VENYA_AGENT", credentialScope: "environment" });
  });

  it("an approved proposal for an executor is refused if the venya session behind it was replaced after it was proposed", async () => {
    const proposed = await call("POST", `/infra/environments/${envId}/console/exec`, mcp, { deviceName: "web-1", command: "/usr/bin/id" });
    const runsBefore = await prisma.infraCommandRun.count();

    // A person reconnects venya (a different login, possibly a different operator's): a new credential row.
    const replacement = newVenyaSession();
    expect((await call("POST", venya("/connect"), human, { serverUrl: VENYA_URL, accessToken: replacement.token })).status).toBeLessThan(300);

    const approved = await call("POST", `/infra/environments/${envId}/ai/pending-actions/${String(proposed.json.pendingActionId)}/approve`, human);

    expect(approved.json).toMatchObject({ isError: true });
    expect(JSON.stringify(approved.json.output)).toContain("the credential that would be presented");
    expect(await prisma.infraCommandRun.count()).toBe(runsBefore);
  });

  it("writes a renewed token back to the database, and a restarted API picks the session up from there", async () => {
    const before = await storedToken();
    // Idle-expire venya's sessions (only TRACE's is in use), so the next call needs a renewal.
    for (const row of await listVenyaSessions()) fixture("idle-session", row);

    expect((await call("GET", venya("/secrets"), human)).status).toBe(200); // forces a renewal
    await app.get(VenyaSessionRegistry).flush();
    const after = await storedToken();
    expect(after).not.toBe(before);

    // "Restart": a second API process on the same database, with nothing in memory.
    const restarted = await boot();
    try {
      const port = (restarted.getHttpServer().address() as AddressInfo).port;
      const status = await fetch(`http://127.0.0.1:${port}${venya("/status")}`, { headers: human });
      expect(((await status.json()) as { state: string }).state).toBe("active");
    } finally {
      await restarted.close();
    }
  });

  it("reports the end of the session honestly, marks nothing OFFLINE that it can't see, and recovers when a person reconnects", async () => {
    for (const row of await listVenyaSessions()) fixture("age-session", row, "15000"); // past venya's hard cap

    const status = await call("GET", venya("/status"), human);
    expect(status.json).toMatchObject({ state: "expired" });
    const secrets = await call("GET", venya("/secrets"), human);
    expect(secrets.status).toBe(409);
    expect(secrets.json).toMatchObject({ code: "VENYA_SESSION_EXPIRED" });

    const web1 = await prisma.infraDevice.findFirstOrThrow({ where: { name: "web-1" } });
    const health = await call("POST", `/infra/environments/${envId}/devices/${web1.id}/check-health`, human);
    expect(health.json).toMatchObject({ onlineState: "UNKNOWN" });

    // A person logs in again (a new venya session) and reconnects.
    const fresh = newVenyaSession();
    const reconnected = await call("POST", venya("/connect"), human, { serverUrl: VENYA_URL, accessToken: fresh.token });
    expect(reconnected.json).toMatchObject({ state: "active", inventory: { alreadyPresent: ["web-1", "db-1"], imported: [] } });
    expect(await prisma.infraCredential.count()).toBe(1); // replaced, not accumulated
    expect(await storedToken()).toBe(fresh.token);
    expect((await call("GET", venya("/status"), human)).json.state).toBe("active");
  });

  it("notices an executor venya has since revoked, and stops calling its device online", async () => {
    fixture("executor", "web-1", "revoked");

    const synced = await call("POST", venya("/sync"), human);

    expect(synced.json).toMatchObject({ noLongerActive: ["web-1"] });
    expect((await prisma.infraDevice.findFirstOrThrow({ where: { name: "web-1" } })).onlineState).toBe("OFFLINE");
    fixture("executor", "web-1", "online");
  });

  it("prefers a device's own credential over an environment-wide one — on a real PostgreSQL, where NULL ordering matters", async () => {
    const sshBox = await prisma.infraDevice.findFirstOrThrow({ where: { name: "ssh-box" } });
    const credentials = `/infra/environments/${envId}/credentials`;
    expect((await call("POST", credentials, human, { label: "device", protocol: "SSH", deviceId: sshBox.id, payload: { username: "device-user", password: "p1" } })).status).toBeLessThan(300);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect((await call("POST", credentials, human, { label: "environment", protocol: "SSH", payload: { username: "env-user", password: "p2" } })).status).toBeLessThan(300);

    // Which credential the route would present is settled; presenting it waits for a person to accept the host (ADR 0011).
    const routes = app.get(AccessRoutesService);
    const route = await routes.routeFor(envId, sshBox.id, "SSH");
    expect(await app.get(CredentialsService).getDecryptedForDevice(envId, sshBox.id, "SSH")).toBeUndefined();
    await routes.acceptSeenIdentity(String(route?.id), "AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl", "user:test");

    const chosen = await app.get(CredentialsService).getDecryptedForDevice(envId, sshBox.id, "SSH");

    expect(chosen?.payload.username).toBe("device-user");
  });

  it("disconnects cleanly: the session is gone, and its devices read UNKNOWN rather than their last state", async () => {
    await call("POST", venya("/sync"), human); // web-1 back to ONLINE
    expect((await prisma.infraDevice.findFirstOrThrow({ where: { name: "web-1" } })).onlineState).toBe("ONLINE");

    const disconnected = await call("DELETE", venya("/session"), human);

    expect(disconnected.json).toEqual({ disconnected: true });
    expect(await prisma.infraCredential.count({ where: { protocol: "VENYA_AGENT" } })).toBe(0);
    expect((await call("GET", venya("/status"), human)).json).toEqual({ state: "not_connected" });
    const venyaDevices = await prisma.infraDevice.findMany({ where: { managementProtocols: { has: "VENYA_AGENT" } } });
    expect(venyaDevices.map((device) => device.onlineState)).toEqual(["UNKNOWN", "UNKNOWN"]);
  });

  /** Ids of every session in the throwaway venya database. */
  async function listVenyaSessions(): Promise<string[]> {
    const listed = fixture("list-sessions");
    return (listed.sessions as number[]).map(String);
  }
});
