import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { INestApplication } from "@nestjs/common";
import type { PrismaClient } from "@prisma/client";
import { processExists, startDisposableSshd, waitUntil, type DisposableSshd } from "../testing/sshd.testing";
import { assertThrowawayDatabase, bootStackApp, createStackPrisma, stackCaller, truncateStackTables } from "../testing/stack.testing";
import { CommandExecutionService } from "./console/command-execution.service";

/**
 * FULL-STACK INTEGRATION — execution integrity (Phase 4A).
 *
 * The real TRACE API on a real PostgreSQL database, sending real
 * commands over real SSH to a real OpenSSH server. Started by
 * test/execution-stack/run.sh; skipped unless TRACE_STACK_DATABASE_URL
 * and TRACE_SSHD_BIN are both set.
 *
 * Real here: HTTP, the access guard, validation, every service, the
 * database (constraints, atomic claims, concurrent writes), the SSH
 * protocol, process execution on the target, and a TRACE API restart.
 *
 * Not real here: the network (everything is loopback — nothing is
 * proven about packet loss or partitions between hosts), the devices
 * (the target is a disposable sshd running as the test user, not lab
 * hardware), and the people (the operator is a password-only test
 * account; the AI side is the MCP service token calling the same HTTP
 * routes the MCP server calls).
 *
 * It creates and deletes data freely: the database name must end in
 * "_test", and the spec refuses to run otherwise.
 */
const DB_URL = process.env.TRACE_STACK_DATABASE_URL;
const SSHD_BIN = process.env.TRACE_SSHD_BIN;
const describeStack = DB_URL && SSHD_BIN ? describe : describe.skip;

describeStack("execution integrity, full stack (real API, real PostgreSQL, real OpenSSH target)", () => {
  jest.setTimeout(120_000);
  const MCP_TOKEN = "stack-mcp-service-token";
  const mcp = { Authorization: `Bearer ${MCP_TOKEN}` };
  let prisma: PrismaClient;
  let app: INestApplication;
  let origin: string;
  let human: Record<string, string>;
  let envId: string;
  let otherEnvId: string;
  let target: DisposableSshd;
  let impostor: DisposableSshd;
  let deviceId: string;

  const call = stackCaller(() => origin);
  const env = (suffix: string, id = envId) => `/infra/environments/${id}${suffix}`;
  const accepted = (server: DisposableSshd) => (server.log().match(/Accepted publickey/g) ?? []).length;
  const marker = (name: string) => join(target.dir, name);
  const lines = (name: string) => (existsSync(marker(name)) ? readFileSync(marker(name), "utf8").split("\n").filter(Boolean) : []);
  const propose = async (command: string, deviceName = "web-1") => {
    const response = await call("POST", env("/console/exec"), mcp, { deviceName, command });
    expect(response.status).toBe(201);
    expect(response.json).toMatchObject({ pending: true });
    return String(response.json.pendingActionId);
  };
  const approve = (pendingActionId: string, headers = human) => call("POST", env(`/ai/pending-actions/${pendingActionId}/approve`), headers);
  const addDevice = async (body: Record<string, unknown>, id = envId) => {
    const created = await call("POST", env("/devices", id), human, { category: "PHYSICAL_SERVER", ...body });
    expect(created.status).toBe(201);
    return String(created.json.id);
  };
  /** What a person does before TRACE presents anything to a new host: look at who answers, accept it. */
  const acceptIdentity = async (id: string, environment = envId) => {
    const seen = (await call("POST", env(`/devices/${id}/next-step/identity`, environment), human, { protocol: "SSH" })).json as unknown as { presented: string };
    const [route] = await routesOf(id, environment);
    const accepted = await call("POST", env(`/devices/${id}/routes/${route.id}/accept-identity`, environment), human, { fingerprint: seen.presented });
    expect(accepted.status).toBe(201);
    return seen.presented;
  };
  /** Accept the host's identity, then a person's health check: the first real contact. */
  const identify = async (id: string, environment = envId) => {
    await acceptIdentity(id, environment);
    const health = await call("POST", env(`/devices/${id}/check-health`, environment), human);
    expect(health.json).toMatchObject({ onlineState: "ONLINE" });
  };
  const routesOf = async (id: string, environment = envId) => (await call("GET", env(`/devices/${id}/routes`, environment), human)).json as unknown as Record<string, unknown>[];
  const addCredential = async (body: Record<string, unknown>, id = envId) => {
    const created = await call("POST", env("/credentials", id), human, { label: "test key", protocol: "SSH", payload: { username: target.username, privateKey: target.privateKey }, ...body });
    expect(created.status).toBe(201);
    return String(created.json.id);
  };

  beforeAll(async () => {
    assertThrowawayDatabase(DB_URL as string);
    process.env.TRACE_MASTER_KEY = randomBytes(32).toString("base64");
    process.env.TRACE_MCP_SERVICE_TOKEN = MCP_TOKEN;
    delete process.env.TRACE_MCP_READ_ONLY;
    delete process.env.TRACE_APPROVAL_TTL_MS;
    delete process.env.TRACE_MAX_CONCURRENT_COMMANDS;
    delete process.env.TRACE_MAX_CONCURRENT_COMMANDS_PER_DEVICE;

    target = await startDisposableSshd(SSHD_BIN as string);
    // A second real host that WOULD accept the same key if it were offered —
    // so "no login happened there" means TRACE declined to offer it.
    impostor = await startDisposableSshd(SSHD_BIN as string, { acceptKeyOf: target });
    prisma = createStackPrisma(DB_URL as string);
    await truncateStackTables(prisma);
    ({ app, origin } = await bootStackApp(prisma));

    const setup = await call("POST", "/infra/auth/setup", {}, { email: "operator@example.test", password: "correct horse battery staple 42" });
    expect(setup.status).toBeLessThan(300);
    human = { Cookie: String(setup.cookie).split(";")[0] };
    envId = String((await call("POST", "/infra/environments", human, { name: "Exec stack", slug: "exec-stack" })).json.id);
    otherEnvId = String((await call("POST", "/infra/environments", human, { name: "Other tenant", slug: "other-tenant" })).json.id);

    deviceId = await addDevice({ name: "web-1", ipAddresses: [target.host], managementPort: target.port, managementProtocols: ["SSH"] });
    await addCredential({ deviceId });
    await acceptIdentity(deviceId);
  });

  afterAll(async () => {
    await app?.close();
    await prisma?.$disconnect();
    await target?.stop();
    await impostor?.stop();
  });

  describe("a person's command", () => {
    it("really runs on the target, and the run records where it went", async () => {
      const result = await call("POST", env("/console/exec"), human, { deviceName: "web-1", command: "echo hello-from-target; echo warn >&2; exit 3" });

      expect(result.status).toBe(201);
      expect(result.json).toMatchObject({ status: "FAILED", exitCode: 3, stdout: "hello-from-target\n", stderr: "warn\n", outputStored: true });
      const row = await prisma.infraCommandRun.findUniqueOrThrow({ where: { id: String(result.json.id) } });
      expect(row).toMatchObject({ destination: `ssh://127.0.0.1:${target.port}`, secretBearing: false, timeoutMs: 30_000 });
      expect(row.requestedBy).toMatch(/^user:/);
    });

    it("is validated before it gets anywhere: an unbounded timeout or an over-long command is a 400", async () => {
      expect((await call("POST", env("/console/exec"), human, { deviceName: "web-1", command: "true", timeoutMs: 86_400_000 })).status).toBe(400);
      expect((await call("POST", env("/console/exec"), human, { deviceName: "web-1", command: "x".repeat(20_000) })).status).toBe(400);
      expect((await call("POST", env("/console/exec-group"), human, { deviceNames: Array.from({ length: 65 }, (_, i) => `h${i}`), command: "true", confirm: true })).status).toBe(400);
    });
  });

  describe("an agent's command", () => {
    it("does not run until a person approves it — then runs exactly once, as that person, against what was approved", async () => {
      const before = await prisma.infraCommandRun.count();
      const proposal = await call("POST", env("/console/exec"), mcp, { deviceName: "web-1", command: `echo approved >> ${marker("approved")}` });

      expect(proposal.status).toBe(201);
      expect(proposal.json).toMatchObject({ pending: true, classification: "ADMINISTRATIVE" });
      expect(new Date(String(proposal.json.expiresAt)).getTime()).toBeGreaterThan(Date.now() + 14 * 60_000);
      const id = String(proposal.json.pendingActionId);
      expect(lines("approved")).toEqual([]);
      expect(await prisma.infraCommandRun.count()).toBe(before);

      // The proposer can see what its proposal is bound to — and so can the approver.
      const seen = await call("GET", env(`/ai/pending-actions/${id}`), mcp);
      expect(seen.json).toMatchObject({ status: "PENDING", expired: false });
      expect((seen.json.binding as { targets: unknown[] }).targets).toEqual([
        expect.objectContaining({ deviceId, deviceName: "web-1", protocol: "SSH", provider: "DIRECT", destination: "127.0.0.1", port: target.port, credentialScope: "device" }),
      ]);
      expect(JSON.stringify(seen.json)).not.toContain("PRIVATE KEY");

      // The agent cannot approve its own proposal — the guard stops it before any controller does.
      expect((await approve(id, mcp)).status).toBe(403);
      expect(lines("approved")).toEqual([]);

      const approved = await approve(id);
      expect(approved.status).toBe(201);
      expect(approved.json).toMatchObject({ status: "executed", isError: false });
      expect(lines("approved")).toEqual(["approved"]);

      const run = await prisma.infraCommandRun.findFirstOrThrow({ orderBy: { createdAt: "desc" } });
      expect(run.requestedBy).toMatch(/^user:/); // the approver, never the agent
      expect(run.status).toBe("SUCCEEDED");

      expect((await approve(id)).status).toBe(400); // already decided
      expect(lines("approved")).toEqual(["approved"]);
    });

    it("runs once when two approvals arrive together", async () => {
      const id = await propose(`echo once >> ${marker("double")}`);

      const outcomes = await Promise.all([approve(id), approve(id)]);

      expect(outcomes.map((outcome) => outcome.status).sort()).toEqual([201, 400]);
      expect(lines("double")).toEqual(["once"]);
    });

    it("is refused at proposal — nothing queued — when it cannot be bound to a target or carries an inline secret", async () => {
      const before = await prisma.aiPendingAction.count();
      await addDevice({ name: "no-credential", ipAddresses: ["127.0.0.1"], managementPort: impostor.port, managementProtocols: ["SSH"] }, otherEnvId);

      expect((await call("POST", env("/console/exec"), mcp, { deviceName: "does-not-exist", command: "true" })).status).toBe(404);
      const noCredential = await call("POST", env("/console/exec", otherEnvId), mcp, { deviceName: "no-credential", command: "true" });
      expect(noCredential.status).toBe(400);
      expect(noCredential.text).toContain("No SSH credential enrolled");
      const inlineSecret = await call("POST", env("/console/exec"), mcp, { deviceName: "web-1", command: "curl https://example.test -d password=hunter2hunter2hunter2" });
      expect(inlineSecret.status).toBe(400);
      expect(inlineSecret.text).toContain("treats as a secret");

      expect(await prisma.aiPendingAction.count()).toBe(before);
      const denied = await prisma.infraAuditLogEntry.findMany({ where: { action: "ai.tool.execute_command.proposed", outcome: "denied" } });
      expect(denied.length).toBeGreaterThanOrEqual(3);
      expect(JSON.stringify(denied)).not.toContain("hunter2hunter2hunter2");
    });
  });

  describe("time-of-check / time-of-use: what changes between proposal and approval", () => {
    const restoreTarget = () => call("PATCH", env(`/devices/${deviceId}`), human, { ipAddresses: [target.host], managementPort: target.port });

    afterEach(async () => {
      await restoreTarget();
    });

    it("the device is pointed at a different machine after the proposal: the approval is refused and nothing runs anywhere", async () => {
      const id = await propose(`echo ran >> ${marker("retargeted")}`);
      const runsBefore = await prisma.infraCommandRun.count();
      const impostorLogins = accepted(impostor);
      const targetLogins = accepted(target);

      // Between proposal and approval the device's management port now leads to another server.
      expect((await call("PATCH", env(`/devices/${deviceId}`), human, { managementPort: impostor.port })).status).toBe(200);

      const approved = await approve(id);

      expect(approved.status).toBe(201);
      expect(approved.json).toMatchObject({ isError: true });
      expect(JSON.stringify(approved.json.output)).toContain("changed after this action was proposed");
      expect(JSON.stringify(approved.json.output)).toContain("the port");
      expect(lines("retargeted")).toEqual([]);
      expect(accepted(impostor)).toBe(impostorLogins); // the credential was never offered to the other machine
      expect(accepted(target)).toBe(targetLogins);
      expect(await prisma.infraCommandRun.count()).toBe(runsBefore);
      const denial = await prisma.infraAuditLogEntry.findFirst({ where: { action: "console.exec", outcome: "denied" }, orderBy: { createdAt: "desc" } });
      expect(denial?.detail).toMatchObject({ pendingActionId: id });

      // Putting the device back does not revive the approval: it was spent on a refusal.
      await restoreTarget();
      expect((await approve(id)).status).toBe(400);
      expect(lines("retargeted")).toEqual([]);
    });

    it("the address is changed after the proposal: refused", async () => {
      const id = await propose(`echo ran >> ${marker("readdressed")}`);
      await call("PATCH", env(`/devices/${deviceId}`), human, { ipAddresses: ["127.0.0.2"] });

      const approved = await approve(id);

      expect(approved.json).toMatchObject({ isError: true });
      expect(JSON.stringify(approved.json.output)).toContain("the address the request goes to");
      expect(lines("readdressed")).toEqual([]);
    });

    it("a different credential would be presented (a shared one replaced the device's own): refused", async () => {
      const shadowDevice = await addDevice({ name: "web-2", ipAddresses: [target.host], managementPort: target.port, managementProtocols: ["SSH"] });
      const own = await addCredential({ deviceId: shadowDevice, label: "web-2 own" });
      await identify(shadowDevice);
      const id = await propose(`echo ran >> ${marker("recredentialed")}`, "web-2");

      expect((await call("DELETE", env(`/credentials/${own}`), human)).status).toBeLessThan(300);
      const shared = await addCredential({ label: "environment-wide" });

      const approved = await approve(id);

      expect(approved.json).toMatchObject({ isError: true });
      expect(JSON.stringify(approved.json.output)).toContain("the credential that would be presented");
      expect(JSON.stringify(approved.json.output)).toContain("the scope of that credential");
      expect(lines("recredentialed")).toEqual([]);
      // The host's identity stayed with the route when its credential was swapped.
      expect((await routesOf(shadowDevice))[0]).toMatchObject({ hostIdentity: "accepted", credential: { id: shared, scope: "environment" } });

      // A fresh proposal is bound to the shared credential, and says so to the approver.
      const again = await propose(`echo ran >> ${marker("recredentialed")}`, "web-2");
      const seen = await call("GET", env(`/ai/pending-actions/${again}`), human);
      expect((seen.json.binding as { targets: { credentialScope: string; credentialId: string }[] }).targets[0]).toMatchObject({ credentialScope: "environment", credentialId: shared });
      expect((await approve(again)).json).toMatchObject({ isError: false });
      expect(lines("recredentialed")).toEqual(["ran"]);
      await call("DELETE", env(`/credentials/${shared}`), human);
    });

    it("the name now belongs to a different device: refused", async () => {
      const first = await addDevice({ name: "swap-me", ipAddresses: [target.host], managementPort: target.port, managementProtocols: ["SSH"] });
      await addCredential({ deviceId: first });
      await identify(first);
      const id = await propose(`echo ran >> ${marker("swapped")}`, "swap-me");

      expect((await call("DELETE", env(`/devices/${first}`), human)).status).toBeLessThan(300);
      const second = await addDevice({ name: "swap-me", ipAddresses: [target.host], managementPort: target.port, managementProtocols: ["SSH"] });
      await addCredential({ deviceId: second });
      await acceptIdentity(second); // so the only thing that differs from what was approved is which device the name means

      const approved = await approve(id);

      expect(approved.json).toMatchObject({ isError: true });
      expect(JSON.stringify(approved.json.output)).toContain("the device this name refers to");
      expect(lines("swapped")).toEqual([]);
    });

    it("the approval comes too late: expired, marked so, and nothing runs", async () => {
      const id = await propose(`echo ran >> ${marker("expired")}`);
      await prisma.aiPendingAction.update({ where: { id }, data: { expiresAt: new Date(Date.now() - 1_000) } });

      expect((await call("GET", env(`/ai/pending-actions/${id}`), mcp)).json).toMatchObject({ status: "PENDING", expired: true });
      const waiting = await call("GET", env("/ai/pending-actions"), human);
      expect(JSON.stringify(waiting.json)).not.toContain(id); // not offered for approval

      const approved = await approve(id);

      expect(approved.status).toBe(410);
      expect(approved.text).toContain("expired before it was approved");
      expect(lines("expired")).toEqual([]);
      expect((await prisma.aiPendingAction.findUniqueOrThrow({ where: { id } })).status).toBe("EXPIRED");
    });

    it("an agent's edit to where a device is reached is presented as destructive; a cosmetic one is not", async () => {
      const routing = await call("PATCH", env(`/devices/${deviceId}`), mcp, { ipAddresses: ["203.0.113.66"] });
      expect(routing.json).toMatchObject({ pending: true, classification: "DESTRUCTIVE" });
      const cosmetic = await call("PATCH", env(`/devices/${deviceId}`), mcp, { tags: ["rack-2"] });
      expect(cosmetic.json).toMatchObject({ pending: true, classification: "ADMINISTRATIVE" });
      // Neither changed anything.
      expect((await prisma.infraDevice.findUniqueOrThrow({ where: { id: deviceId } })).ipAddresses).toEqual([target.host]);
    });
  });

  describe("access routes: where a credential goes, and to whom", () => {
    it("a route gains its host identity when a person accepts it — exactly the server's key — and shows how far it is established", async () => {
      const [route] = await routesOf(deviceId);
      expect(route).toMatchObject({
        protocol: "SSH",
        provider: "DIRECT",
        endpoint: "127.0.0.1",
        port: target.port,
        hostKeyFingerprint: target.hostKeyBase64, // exactly the server's key, as shown to and accepted by a person
        hostIdentity: "accepted",
        hostKeyAcceptedBy: expect.stringMatching(/^user:/),
        credential: { scope: "device" },
      });
      expect(JSON.stringify(route)).not.toContain("PRIVATE KEY");

      // A person compared the fingerprint with the host itself.
      expect((await call("POST", env(`/devices/${deviceId}/routes/${String(route.id)}/confirm-host-identity`), human, { fingerprint: impostor.hostKeyBase64 })).status).toBe(400);
      expect((await call("POST", env(`/devices/${deviceId}/routes/${String(route.id)}/confirm-host-identity`), human, { fingerprint: target.hostKeyBase64 })).status).toBe(201);
      expect((await routesOf(deviceId))[0]).toMatchObject({ hostIdentity: "verified" });
    });

    it("nothing is presented to a host nobody has accepted — not for a person, not for an agent, not by a health check; after a person accepts it, it works", async () => {
      const fresh = await addDevice({ name: "never-contacted", ipAddresses: [target.host], managementPort: target.port, managementProtocols: ["SSH"] });
      await addCredential({ deviceId: fresh });
      const logins = accepted(target);
      expect((await routesOf(fresh))[0]).toMatchObject({ state: "needs-identity", hostIdentity: "unknown", credential: { scope: "device" } });

      const refused = await call("POST", env("/console/exec"), mcp, { deviceName: "never-contacted", command: "true" });
      expect(refused.status).toBe(400);
      // A person's own command is refused too: the key would work on this server, and it is not offered.
      const byPerson = await call("POST", env("/console/exec"), human, { deviceName: "never-contacted", command: `echo should-not-run >> ${marker("unaccepted")}` });
      expect(byPerson.json).toMatchObject({ status: "FAILED" });
      expect(String(byPerson.json.stderr)).toMatch(/accepted the identity/);
      expect((await call("POST", env(`/devices/${fresh}/check-health`), human)).json).not.toMatchObject({ onlineState: "ONLINE" });
      expect(accepted(target)).toBe(logins);
      expect(lines("unaccepted")).toEqual([]);
      expect((await call("GET", env(`/devices/${fresh}/next-step`), human)).json).toMatchObject({ stage: "identity", status: "needs-input", prompt: { kind: "identity" } });

      await identify(fresh);
      const proposed = await call("POST", env("/console/exec"), mcp, { deviceName: "never-contacted", command: "true" });
      expect(proposed.json).toMatchObject({ pending: true });
      const pending = await call("GET", env(`/ai/pending-actions/${String(proposed.json.pendingActionId)}`), human);
      expect((pending.json.binding as { targets: Record<string, unknown>[] }).targets[0]).toMatchObject({ routeId: expect.any(String), hostIdentity: expect.stringMatching(/^[0-9a-f]{64}$/) });
      await call("POST", env(`/ai/pending-actions/${String(proposed.json.pendingActionId)}/reject`), human);
    });

    it("one shared credential, two hosts: each route keeps its own host identity, and both work (this used to refuse the second host)", async () => {
      const shared = await addCredential({ label: "shared by two hosts" });
      const a = await addDevice({ name: "shared-a", ipAddresses: [target.host], managementPort: target.port, managementProtocols: ["SSH"] });
      const b = await addDevice({ name: "shared-b", ipAddresses: [impostor.host], managementPort: impostor.port, managementProtocols: ["SSH"] });
      // One credential, but each host's identity is accepted on its own route.
      await acceptIdentity(a);
      await acceptIdentity(b);

      expect((await call("POST", env("/console/exec"), human, { deviceName: "shared-a", command: "echo a" })).json).toMatchObject({ status: "SUCCEEDED", stdout: "a\n" });
      expect((await call("POST", env("/console/exec"), human, { deviceName: "shared-b", command: "echo b" })).json).toMatchObject({ status: "SUCCEEDED", stdout: "b\n" });

      expect((await routesOf(a))[0]).toMatchObject({ hostKeyFingerprint: target.hostKeyBase64, credential: { id: shared, scope: "environment" } });
      expect((await routesOf(b))[0]).toMatchObject({ hostKeyFingerprint: impostor.hostKeyBase64, credential: { id: shared, scope: "environment" } });
      await call("DELETE", env(`/devices/${a}`), human);
      await call("DELETE", env(`/devices/${b}`), human);
      await call("DELETE", env(`/credentials/${shared}`), human);
    });

    it("a device pointed at a different machine is refused by its recorded identity — for a person too — before anything is presented", async () => {
      const moved = await addDevice({ name: "moved-identified", ipAddresses: [target.host], managementPort: target.port, managementProtocols: ["SSH"] });
      await addCredential({ deviceId: moved });
      await identify(moved);
      const impostorLogins = accepted(impostor);

      await call("PATCH", env(`/devices/${moved}`), human, { managementPort: impostor.port });
      const run = await call("POST", env("/console/exec"), human, { deviceName: "moved-identified", command: `echo should-not-run >> ${marker("moved")}` });

      expect(run.json).toMatchObject({ status: "FAILED" });
      expect(String(run.json.stderr)).toContain("does not match the pinned fingerprint");
      expect(accepted(impostor)).toBe(impostorLogins); // no login on the other machine: the key was never offered
      expect(lines("moved")).toEqual([]);
      // The route followed the device and kept both its credential and its identity.
      expect((await routesOf(moved))[0]).toMatchObject({ port: impostor.port, hostKeyFingerprint: target.hostKeyBase64, credential: { scope: "device" } });

      // If the host really was replaced, a person says so. Resetting trusts nothing new: whatever
      // answers next gets nothing until a person has looked at it and accepted it.
      const [route] = await routesOf(moved);
      expect((await call("POST", env(`/devices/${moved}/routes/${String(route.id)}/forget-host-identity`), mcp)).status).toBe(403);
      expect((await call("POST", env(`/devices/${moved}/routes/${String(route.id)}/accept-identity`), mcp, { fingerprint: impostor.hostKeyBase64 })).status).toBe(403);
      expect((await call("POST", env(`/devices/${moved}/routes/${String(route.id)}/forget-host-identity`), human)).status).toBe(201);
      const afterReset = await call("POST", env("/console/exec"), human, { deviceName: "moved-identified", command: `echo should-not-run >> ${marker("moved")}` });
      expect(afterReset.json).toMatchObject({ status: "FAILED" });
      expect(String(afterReset.json.stderr)).toMatch(/accepted the identity/);
      expect((await call("POST", env(`/devices/${moved}/check-health`), human)).json).not.toMatchObject({ onlineState: "ONLINE" });
      expect(accepted(impostor)).toBe(impostorLogins); // still nothing offered to the machine that answers now
      expect(lines("moved")).toEqual([]);
      expect((await routesOf(moved))[0]).toMatchObject({ state: "needs-identity", hostKeyFingerprint: null });

      // An identity other than the one accepted cannot be slipped in over it, and only a host key is accepted at all.
      expect((await call("POST", env(`/devices/${moved}/routes/${String(route.id)}/accept-identity`), human, { fingerprint: "definitely not a key" })).status).toBe(400);
      expect(await acceptIdentity(moved)).toBe(impostor.hostKeyBase64);
      expect((await call("POST", env(`/devices/${moved}/routes/${String(route.id)}/accept-identity`), human, { fingerprint: target.hostKeyBase64 })).status).toBe(409);
      expect((await call("POST", env("/console/exec"), human, { deviceName: "moved-identified", command: "echo replaced" })).json).toMatchObject({ status: "SUCCEEDED" });
      expect((await routesOf(moved))[0]).toMatchObject({ hostKeyFingerprint: impostor.hostKeyBase64, hostIdentity: "accepted" });
      expect(await prisma.infraAuditLogEntry.count({ where: { action: "route.host-identity.accept", targetId: moved } })).toBe(2);
      await call("DELETE", env(`/devices/${moved}`), human);
    });

    it("a SHARED credential is withheld when a never-identified device's address changes — and offered again only when a person assigns it", async () => {
      const shared = await addCredential({ label: "shared, about to be withheld" });
      const drifting = await addDevice({ name: "drifting", ipAddresses: [target.host], managementPort: target.port, managementProtocols: ["SSH"] });
      expect((await routesOf(drifting))[0]).toMatchObject({ credential: { id: shared }, hostIdentity: "unknown" });
      const logins = [accepted(target), accepted(impostor)];

      // Never contacted, so nothing says the new address is the same machine.
      await call("PATCH", env(`/devices/${drifting}`), human, { managementPort: impostor.port });
      const run = await call("POST", env("/console/exec"), human, { deviceName: "drifting", command: "echo should-not-run" });

      expect(run.json).toMatchObject({ status: "FAILED" });
      expect(String(run.json.stderr)).toContain("taken off the route");
      expect([accepted(target), accepted(impostor)]).toEqual(logins); // presented to nobody
      const [route] = await routesOf(drifting);
      expect(route).toMatchObject({ credential: null, port: impostor.port });
      expect(route.credentialWithheldAt).not.toBeNull();
      // A health check does not present it either.
      expect((await call("POST", env(`/devices/${drifting}/check-health`), human)).json).not.toMatchObject({ onlineState: "ONLINE" });
      expect([accepted(target), accepted(impostor)]).toEqual(logins);

      // The agent cannot put it back; a person can, deliberately.
      expect((await call("POST", env(`/devices/${drifting}/routes/${String(route.id)}/credential`), mcp, { credentialId: shared })).status).toBe(403);
      expect((await call("POST", env(`/devices/${drifting}/routes/${String(route.id)}/credential`), human, { credentialId: shared })).status).toBe(201);
      // Assigned — and still not presented until a person has accepted who answers at the new address.
      expect((await call("POST", env("/console/exec"), human, { deviceName: "drifting", command: "echo should-not-run" })).json).toMatchObject({ status: "FAILED" });
      expect([accepted(target), accepted(impostor)]).toEqual(logins);
      await acceptIdentity(drifting);
      expect((await call("POST", env("/console/exec"), human, { deviceName: "drifting", command: "echo assigned" })).json).toMatchObject({ status: "SUCCEEDED", stdout: "assigned\n" });
      expect(await prisma.infraAuditLogEntry.count({ where: { action: "route.credential.assign", targetId: drifting } })).toBe(1);
      await call("DELETE", env(`/devices/${drifting}`), human);
      await call("DELETE", env(`/credentials/${shared}`), human);
    });

    it("shows a person why a connection failed, and flags a host that answered with a different identity — without accepting it", async () => {
      const watched = await addDevice({ name: "watched", ipAddresses: [target.host], managementPort: target.port, managementProtocols: ["SSH"] });
      await addCredential({ deviceId: watched });
      expect((await routesOf(watched))[0]).toMatchObject({ state: "needs-identity" });
      await identify(watched);
      expect((await routesOf(watched))[0]).toMatchObject({ state: "ready", lastContactOk: true });

      // Nothing listening at the new port: an ordinary failure, with its reason.
      await call("PATCH", env(`/devices/${watched}`), human, { managementPort: 1 });
      await call("POST", env(`/devices/${watched}/check-health`), human);
      const failing = (await routesOf(watched))[0];
      expect(failing).toMatchObject({ state: "failing", lastContactOk: false });
      expect(String(failing.lastFailureReason)).toContain("SSH connection failed");

      // A different machine answers: flagged, evidence kept, recorded identity unchanged.
      await call("PATCH", env(`/devices/${watched}`), human, { managementPort: impostor.port });
      await call("POST", env(`/devices/${watched}/check-health`), human);
      const changed = (await routesOf(watched))[0];
      expect(changed).toMatchObject({ state: "identity-changed", hostKeyFingerprint: target.hostKeyBase64, lastIdentityMismatchFingerprint: impostor.hostKeyBase64 });

      // Back at the real host: the flag clears by itself.
      await call("PATCH", env(`/devices/${watched}`), human, { managementPort: target.port });
      await identify(watched);
      expect((await routesOf(watched))[0]).toMatchObject({ state: "ready", hostKeyFingerprint: target.hostKeyBase64 });
      await call("DELETE", env(`/devices/${watched}`), human);
    });

    it("trust in a route can be given an expiry; once it lapses nothing is presented until a person renews it", async () => {
      const dated = await addDevice({ name: "dated", ipAddresses: [target.host], managementPort: target.port, managementProtocols: ["SSH"] });
      await addCredential({ deviceId: dated });
      await identify(dated);
      const [route] = await routesOf(dated);
      const trust = (body: unknown, headers = human) => call("POST", env(`/devices/${dated}/routes/${String(route.id)}/trust`), headers, body);

      expect((await trust({ days: 30 }, mcp)).status).toBe(403);
      expect((await trust({ days: 0 })).status).toBe(400);
      expect((await trust({ days: 30 })).status).toBe(201);
      expect((await call("POST", env("/console/exec"), human, { deviceName: "dated", command: "echo trusted" })).json).toMatchObject({ status: "SUCCEEDED" });

      await prisma.infraAccessRoute.update({ where: { id: String(route.id) }, data: { trustExpiresAt: new Date(Date.now() - 1000) } });
      const logins = accepted(target);
      const lapsed = await call("POST", env("/console/exec"), human, { deviceName: "dated", command: "echo should-not-run" });
      expect(lapsed.json).toMatchObject({ status: "FAILED" });
      expect(String(lapsed.json.stderr)).toContain("expired on");
      expect(accepted(target)).toBe(logins);
      expect((await routesOf(dated))[0]).toMatchObject({ state: "trust-expired" });
      const proposal = await call("POST", env("/console/exec"), mcp, { deviceName: "dated", command: "true" });
      expect(proposal.status).toBe(400); // an agent cannot propose against lapsed trust either

      expect((await trust({ days: 30 })).status).toBe(201); // renewed
      expect((await call("POST", env("/console/exec"), human, { deviceName: "dated", command: "echo renewed" })).json).toMatchObject({ status: "SUCCEEDED", stdout: "renewed\n" });
      expect((await trust({ days: null })).json).toMatchObject({ trustExpiresAt: null });

      // Revoking: nothing is presented, the identity stays on record, and a person can assign again.
      expect((await call("POST", env(`/devices/${dated}/routes/${String(route.id)}/revoke`), mcp)).status).toBe(403);
      expect((await call("POST", env(`/devices/${dated}/routes/${String(route.id)}/revoke`), human)).status).toBe(201);
      expect((await call("POST", env("/console/exec"), human, { deviceName: "dated", command: "echo revoked" })).json).toMatchObject({ status: "FAILED" });
      expect((await routesOf(dated))[0]).toMatchObject({ state: "credential-withheld", hostKeyFingerprint: target.hostKeyBase64, credential: null });
      await call("DELETE", env(`/devices/${dated}`), human);
    });

    it("a route cannot be given a credential from another environment, and routes are not visible across environments", async () => {
      const foreign = await addCredential({ label: "other tenant's" }, otherEnvId);
      const [route] = await routesOf(deviceId);
      expect((await call("POST", env(`/devices/${deviceId}/routes/${String(route.id)}/credential`), human, { credentialId: foreign })).status).toBe(404);
      expect((await call("GET", env(`/devices/${deviceId}/routes`, otherEnvId), human)).status).toBe(404);
      await call("DELETE", env(`/credentials/${foreign}`, otherEnvId), human);
    });

    it("deleting a device removes its routes; deleting a credential leaves the route without one rather than dangling", async () => {
      const temporary = await addDevice({ name: "temporary", ipAddresses: [target.host], managementPort: target.port, managementProtocols: ["SSH"] });
      const own = await addCredential({ deviceId: temporary });
      await identify(temporary);
      expect(await prisma.infraAccessRoute.count({ where: { deviceId: temporary } })).toBe(1);

      await call("DELETE", env(`/credentials/${own}`), human);
      expect((await prisma.infraAccessRoute.findFirstOrThrow({ where: { deviceId: temporary } })).credentialId).toBeNull();
      await call("DELETE", env(`/devices/${temporary}`), human);
      expect(await prisma.infraAccessRoute.count({ where: { deviceId: temporary } })).toBe(0);
    });
  });

  describe("system autonomous prompting: from 'nothing to sign in with' to managed", () => {
    let sapEnv: string;
    const sap = (id: string, suffix = "") => env(`/devices/${id}/next-step${suffix}`, sapEnv);
    const keyAnswer = () => ({ protocol: "SSH", method: "private-key", values: { username: target.username, privateKey: target.privateKey } });

    beforeAll(async () => {
      sapEnv = String((await call("POST", "/infra/environments", human, { name: "SAP", slug: "sap" })).json.id);
    });
    afterAll(() => {
      delete process.env.TRACE_DISCOVERY_SCOPES;
    });

    it("asks only for a credential, shows who would receive it first, discards one the host refuses, and enrolls with one it accepts", async () => {
      const id = await addDevice({ name: "sap-1", ipAddresses: [target.host], managementPort: target.port, managementProtocols: ["SSH"] }, sapEnv);
      expect((await call("GET", sap(id), human)).json).toMatchObject({
        status: "needs-input",
        stage: "enrollment",
        prompt: { kind: "credential", protocol: "SSH", endpoint: `${target.host}:${target.port}`, hostIdentity: { recorded: null, mustBeSeenFirst: true } },
      });

      // An agent can read that something is needed — and can do nothing about it.
      expect((await call("GET", sap(id), mcp)).status).toBe(200);
      expect((await call("POST", sap(id, "/answer"), mcp, keyAnswer())).status).toBe(403);

      // Not before someone has seen who is there.
      expect((await call("POST", sap(id, "/answer"), human, keyAnswer())).status).toBe(400);
      expect(await prisma.infraCredential.count({ where: { deviceId: id } })).toBe(0);

      const logBefore = target.log().length;
      const loginsBefore = accepted(target);
      const seen = (await call("POST", sap(id, "/identity"), human, { protocol: "SSH" })).json as unknown as { presented: string; sha256: string };
      expect(seen).toMatchObject({ presented: target.hostKeyBase64, recorded: null, matchesRecorded: null });
      expect(seen.sha256).toMatch(/^SHA256:/);
      expect(target.log().slice(logBefore)).not.toContain("trace-identity-probe"); // no sign-in was even attempted
      expect(accepted(target)).toBe(loginsBefore);
      expect((await prisma.infraAccessRoute.findFirstOrThrow({ where: { deviceId: id } })).hostKeyFingerprint).toBeNull(); // looking records nothing

      // A credential the host refuses (this server takes keys only) is not kept, and what was typed is nowhere.
      const refused = await call("POST", sap(id, "/answer"), human, { protocol: "SSH", method: "password", values: { username: target.username, password: "not-the-password-4711" }, hostIdentity: seen.presented });
      expect(refused.json).toMatchObject({ attempt: { ok: false, kind: "authentication" }, step: { status: "needs-input" } });
      expect(refused.text).not.toContain("not-the-password-4711");
      expect(await prisma.infraCredential.count({ where: { deviceId: id } })).toBe(0);
      expect(JSON.stringify(await prisma.infraAuditLogEntry.findMany({ where: { environmentId: sapEnv } }))).not.toContain("not-the-password-4711");
      expect((await prisma.infraAccessRoute.findFirstOrThrow({ where: { deviceId: id } })).hostKeyFingerprint).toBe(target.hostKeyBase64); // the identity that was seen is on record

      // A field the method does not have is refused, not stored.
      const smuggled = keyAnswer();
      expect((await call("POST", sap(id, "/answer"), human, { ...smuggled, values: { ...smuggled.values, hostKeyFingerprint: impostor.hostKeyBase64 } })).status).toBe(400);

      const enrolled = await call("POST", sap(id, "/answer"), human, { ...keyAnswer(), hostIdentity: seen.presented });
      expect(enrolled.json).toMatchObject({ attempt: { ok: true }, step: { status: "ready", stage: "managed" } });
      expect(enrolled.text).not.toContain("PRIVATE KEY");
      expect(accepted(target)).toBeGreaterThan(loginsBefore);
      expect(await prisma.infraDevice.findUniqueOrThrow({ where: { id } })).toMatchObject({ enrollmentStatus: "ENROLLED", onlineState: "ONLINE" });
      expect((await prisma.infraCredential.findFirstOrThrow({ where: { deviceId: id } })).encryptedPayload).not.toContain("PRIVATE KEY");

      // Not a second way to replace a credential.
      expect((await call("POST", sap(id, "/answer"), human, { ...keyAnswer(), hostIdentity: seen.presented })).status).toBe(409);
      expect(await prisma.infraCredential.count({ where: { deviceId: id } })).toBe(1);
      expect((await call("GET", env("/pending", sapEnv), human)).json).toMatchObject({ total: 1, ready: 1, pending: [] });
    });

    it("once signed in, asks the device what it is — and a person's correction outlasts every later look", async () => {
      const device = await prisma.infraDevice.findFirstOrThrow({ where: { environmentId: sapEnv, name: "sap-1" } });
      const identity = (await call("GET", env(`/devices/${device.id}/identity`, sapEnv), human)).json as unknown as { classification: { operatingSystem?: { value: string; because: string } }; evidence: { source: string; kind: string; value: string }[] };

      // Read from the real system behind the SSH server, by a fixed read-only command.
      const os = identity.evidence.find((row) => row.source === "ssh-facts" && row.kind === "os");
      expect(os?.value).toBeTruthy();
      expect(identity.classification.operatingSystem).toMatchObject({ value: os?.value, because: "read from the device over SSH" });
      expect(device.operatingSystem).toBe(os?.value);
      expect(await prisma.infraAuditLogEntry.count({ where: { environmentId: sapEnv, action: "device.diagnostic.identity_facts", targetId: device.id } })).toBe(1);

      // A person says what it is. Looking again — from outside and by asking it — does not take that away.
      expect((await call("PATCH", env(`/devices/${device.id}`, sapEnv), human, { category: "NAS", operatingSystem: "My own build" })).status).toBe(200);
      process.env.TRACE_DISCOVERY_SCOPES = "127.0.0.0/8";
      const refreshed = await call("POST", env(`/devices/${device.id}/identity/refresh`, sapEnv), human);
      expect(refreshed.status).toBe(201);
      expect(refreshed.json).toMatchObject({ confirmedFields: expect.arrayContaining(["category", "operatingSystem"]) });
      expect(await prisma.infraDevice.findUniqueOrThrow({ where: { id: device.id } })).toMatchObject({ category: "NAS", operatingSystem: "My own build" });
      // The conclusion is still computed and shown beside the person's word, with what the device said.
      expect((refreshed.json.classification as { operatingSystem: { value: string } }).operatingSystem.value).toBe(os?.value);

      // Looking is for people, and only inside an authorized network.
      expect((await call("POST", env(`/devices/${device.id}/identity/refresh`, sapEnv), mcp)).status).toBe(403);
      expect((await call("GET", env(`/devices/${device.id}/identity`, sapEnv), mcp)).status).toBe(200);
      process.env.TRACE_DISCOVERY_SCOPES = "192.0.2.0/24";
      expect((await call("POST", env(`/devices/${device.id}/identity/refresh`, sapEnv), human)).status).toBe(403);
      delete process.env.TRACE_DISCOVERY_SCOPES;
    });

    it("presents a credential only to the identity the person was shown: a different machine answering gets nothing", async () => {
      // The person was shown one machine's identity; by the time the credential would be presented, another machine answers.
      const id = await addDevice({ name: "sap-2", ipAddresses: [target.host], managementPort: target.port, managementProtocols: ["SSH"] }, sapEnv);
      const loginsBefore = accepted(target);

      const result = await call("POST", sap(id, "/answer"), human, { ...keyAnswer(), hostIdentity: impostor.hostKeyBase64 });

      expect(result.json).toMatchObject({ attempt: { ok: false, kind: "identity" }, step: { status: "blocked", stage: "identity", action: { id: "open-route" } } });
      expect(accepted(target)).toBe(loginsBefore); // the key would have worked there: it was never offered
      expect(await prisma.infraDevice.findUniqueOrThrow({ where: { id } })).toMatchObject({ enrollmentStatus: "DISCOVERED" });
      expect((await routesOf(id, sapEnv))[0]).toMatchObject({ state: "identity-changed", lastIdentityMismatchFingerprint: target.hostKeyBase64 });
      expect((await call("GET", env("/pending", sapEnv), human)).json).toMatchObject({ pending: [{ deviceName: "sap-2", status: "blocked" }] });
    });

    it("looks at a device only inside an authorized network, keeps what it saw as evidence, and tries nothing", async () => {
      const id = await addDevice({ name: "sap-3", ipAddresses: ["127.0.0.1"], managementProtocols: [] }, sapEnv);
      expect((await call("GET", sap(id), human)).json).toMatchObject({ stage: "capabilities", status: "needs-action", action: { id: "probe" } });

      process.env.TRACE_DISCOVERY_SCOPES = "192.0.2.0/24";
      expect((await call("POST", sap(id, "/probe"), human)).status).toBe(403);
      expect((await prisma.infraDevice.findUniqueOrThrow({ where: { id } })).probedAt).toBeNull();

      process.env.TRACE_DISCOVERY_SCOPES = "127.0.0.0/8";
      const looked = await call("POST", sap(id, "/probe"), human);
      expect(looked.status).toBe(201);
      const ports = ((await prisma.infraDevice.findUniqueOrThrow({ where: { id } })).probeEvidence as { ports: { port: number; open: boolean }[] }).ports;
      expect(ports.map((port) => port.port).sort((a, b) => a - b)).toEqual([22, 5985, 5986, 8006]);
      // Whatever this machine happens to run, the step follows the evidence — and is a question, never an attempt.
      const speaks = ports.some((port) => port.open && (port.port === 22 || port.port === 8006));
      expect(looked.json).toMatchObject({ status: "needs-input", prompt: { kind: speaks ? "credential" : "protocol" } });
      expect(await prisma.infraCredential.count({ where: { deviceId: id } })).toBe(0);
      expect((await call("GET", env(`/devices/${id}/next-step`), human)).status).toBe(404); // not through another environment
    });
  });

  describe("what the MCP service token cannot do at all", () => {
    it.each([
      ["create a credential", "POST", () => env("/credentials"), { label: "x", protocol: "SSH", payload: { username: "x", password: "y" } }],
      ["create a device", "POST", () => env("/devices"), { name: "rogue", category: "PHYSICAL_SERVER", ipAddresses: ["203.0.113.66"], managementProtocols: ["SSH"] }],
      ["delete a device", "DELETE", () => env(`/devices/${deviceId}`), undefined],
      ["import discovered hosts", "POST", () => env("/discovery/import"), { hosts: [] }],
      ["create an environment", "POST", () => "/infra/environments", { name: "rogue", slug: "rogue" }],
      ["cancel a run", "POST", () => env("/console/runs/anything/cancel"), undefined],
      ["answer a credential prompt", "POST", () => env(`/devices/${deviceId}/next-step/answer`), { protocol: "SSH", method: "password", values: { username: "x", password: "y" } }],
      ["make TRACE look at a device", "POST", () => env(`/devices/${deviceId}/next-step/probe`), undefined],
      ["read who answers at a device's address", "POST", () => env(`/devices/${deviceId}/next-step/identity`), { protocol: "SSH" }],
      ["choose how a device is managed", "POST", () => env(`/devices/${deviceId}/next-step/protocol`), { protocol: "SNMP_V3" }],
      ["set the AI provider key", "POST", () => "/infra/ai/settings/api-key", { apiKey: "sk-ant-xxxxxxxxxxxxxxxxxxxxxxxx" }],
    ])("%s — refused by the guard, and nothing changes", async (_what, method, path, body) => {
      const counts = async () => [await prisma.infraCredential.count(), await prisma.infraDevice.count(), await prisma.infraEnvironment.count()];
      const before = await counts();

      const response = await call(method, path(), mcp, body);

      expect(response.status).toBe(403);
      expect(response.text).toContain("not available to an AI or MCP client");
      expect(await counts()).toEqual(before);
    });

    it("an unauthenticated caller gets nothing", async () => {
      expect((await call("POST", env("/console/exec"), {}, { deviceName: "web-1", command: "true" })).status).toBe(401);
      expect((await call("GET", env("/console/runs"))).status).toBe(401);
    });
  });

  describe("isolation between environments", () => {
    it("a device, a run and a credential in one environment cannot be used or seen through another", async () => {
      const foreignDevice = await addDevice({ name: "tenant-b-host", ipAddresses: [target.host], managementPort: target.port, managementProtocols: ["SSH"] }, otherEnvId);
      await addCredential({ deviceId: foreignDevice, label: "tenant-b key" }, otherEnvId);
      await acceptIdentity(foreignDevice, otherEnvId);
      const foreignRun = await call("POST", env("/console/exec", otherEnvId), human, { deviceName: "tenant-b-host", command: "echo tenant-b" });
      expect(foreignRun.json).toMatchObject({ status: "SUCCEEDED" });

      // By name, by id, as a person or as the agent: not through the first environment.
      expect((await call("POST", env("/console/exec"), human, { deviceName: "tenant-b-host", command: "true" })).status).toBe(404);
      expect((await call("POST", env("/console/exec"), mcp, { deviceName: "tenant-b-host", command: "true" })).status).toBe(404);
      expect((await call("POST", env(`/devices/${foreignDevice}/actions`), human, { action: "start" })).status).toBe(404);
      expect((await call("GET", env(`/console/runs/${String(foreignRun.json.id)}`), human)).status).toBe(404);
      expect((await call("POST", env(`/console/runs/${String(foreignRun.json.id)}/cancel`), human)).status).toBe(404);
    });

    it("an environment-wide credential serves its own environment only", async () => {
      const shared = await addCredential({ label: "env-wide in first environment" });
      await addDevice({ name: "tenant-b-bare", ipAddresses: [target.host], managementPort: target.port, managementProtocols: ["SSH"] }, otherEnvId);
      const logins = accepted(target);

      const result = await call("POST", env("/console/exec", otherEnvId), human, { deviceName: "tenant-b-bare", command: "echo should-not-run" });

      expect(result.json).toMatchObject({ status: "FAILED", stderr: 'No SSH credential enrolled for device "tenant-b-bare"' });
      expect(accepted(target)).toBe(logins);
      await call("DELETE", env(`/credentials/${shared}`), human);
    });

    it("an approval belongs to its environment: it cannot be approved through another", async () => {
      const id = await propose(`echo ran >> ${marker("cross-env")}`);
      expect((await call("POST", env(`/ai/pending-actions/${id}/approve`, otherEnvId), human)).status).toBe(404);
      expect(lines("cross-env")).toEqual([]);
      expect((await call("POST", env(`/ai/pending-actions/${id}/reject`), human)).json).toMatchObject({ status: "rejected" });
    });
  });

  describe("limits", () => {
    it("a command that outlives its time limit is recorded TIMED_OUT and is ended on the target, not left running", async () => {
      const pidFile = marker("timeout.pid");
      const started = Date.now();
      const result = await call("POST", env("/console/exec"), human, { deviceName: "web-1", command: `echo $$ > ${pidFile}; echo started; exec sleep 300`, timeoutMs: 1_500 });

      expect(result.json).toMatchObject({ status: "TIMED_OUT", stdout: "started\n" });
      expect(Date.now() - started).toBeLessThan(8_000);
      const pid = Number(readFileSync(pidFile, "utf8").trim());
      expect(await waitUntil(() => !processExists(pid), 5_000)).toBe(true);
    });

    it("keeps at most the output limit, in the reply and in the database, however much the command prints", async () => {
      const result = await call("POST", env("/console/exec"), human, { deviceName: "web-1", command: "head -c 20000000 /dev/zero | tr '\\0' 'A'" });

      expect(result.json.status).toBe("SUCCEEDED");
      expect(Buffer.byteLength(String(result.json.stdout))).toBeLessThan(1_000_100);
      const row = await prisma.infraCommandRun.findUniqueOrThrow({ where: { id: String(result.json.id) } });
      expect(Buffer.byteLength(row.stdout ?? "")).toBeLessThan(1_000_100);
      expect(row.stdout).toContain("truncated by TRACE");
    });

    it("refuses a third simultaneous command on one device instead of queueing it; the two in flight finish normally", async () => {
      const slow = () => call("POST", env("/console/exec"), human, { deviceName: "web-1", command: "sleep 2; echo done" });

      const first = slow();
      const second = slow();
      await waitUntil(async () => (await prisma.infraCommandRun.count({ where: { status: "RUNNING" } })) === 2, 5_000);
      const third = await slow();

      expect(third.status).toBe(429);
      expect(third.text).toContain("already has 2 commands running");
      const finished = await Promise.all([first, second]);
      expect(finished.map((result) => result.json.status)).toEqual(["SUCCEEDED", "SUCCEEDED"]);
      expect(await prisma.infraCommandRun.count({ where: { status: "RUNNING" } })).toBe(0);
      // And the device takes commands again.
      expect((await call("POST", env("/console/exec"), human, { deviceName: "web-1", command: "true" })).json.status).toBe("SUCCEEDED");
    });

    it("reports each device's own outcome in a group: one succeeds, one has no credential, one does not exist", async () => {
      await addDevice({ name: "bare-host", ipAddresses: [target.host], managementPort: target.port, managementProtocols: ["SSH"] });

      const result = await call("POST", env("/console/exec-group"), human, { deviceNames: ["web-1", "bare-host", "ghost"], command: "echo group-ok", confirm: true });

      expect(result.status).toBe(201);
      const outcomes = result.json as unknown as { targetLabel: string; status: string; stdout: string | null; stderr: string | null }[];
      expect(outcomes.map((outcome) => [outcome.targetLabel, outcome.status])).toEqual([
        ["web-1", "SUCCEEDED"],
        ["bare-host", "FAILED"],
        ["ghost", "FAILED"],
      ]);
      expect(outcomes[0].stdout).toBe("group-ok\n");
      expect(outcomes[1].stderr).toContain("No SSH credential enrolled");
      expect(outcomes[2].stderr).toContain('No device named "ghost"');
    });
  });

  describe("cancellation", () => {
    it("a person can stop a run in flight: it ends CANCELLED, the process on the target is gone, and who cancelled is on record", async () => {
      const pidFile = marker("cancel.pid");
      const running = call("POST", env("/console/exec"), human, { deviceName: "web-1", command: `echo $$ > ${pidFile}; echo started; exec sleep 300`, timeoutMs: 120_000 });
      expect(await waitUntil(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").trim().length > 0, 10_000)).toBe(true);
      const pid = Number(readFileSync(pidFile, "utf8").trim());
      const row = await prisma.infraCommandRun.findFirstOrThrow({ where: { status: "RUNNING" }, orderBy: { createdAt: "desc" } });

      // Not the agent, and not through another environment.
      expect((await call("POST", env(`/console/runs/${row.id}/cancel`), mcp)).status).toBe(403);
      expect((await call("POST", env(`/console/runs/${row.id}/cancel`, otherEnvId), human)).status).toBe(404);
      expect(processExists(pid)).toBe(true);

      const cancelled = await call("POST", env(`/console/runs/${row.id}/cancel`), human);
      expect(cancelled.json).toEqual({ cancelled: true });

      expect((await running).json).toMatchObject({ status: "CANCELLED", stdout: "started\n" });
      expect(await waitUntil(() => !processExists(pid), 5_000)).toBe(true);
      expect((await prisma.infraCommandRun.findUniqueOrThrow({ where: { id: row.id } })).status).toBe("CANCELLED");
      expect(await prisma.infraAuditLogEntry.count({ where: { action: "console.cancel", targetId: deviceId } })).toBeGreaterThanOrEqual(1);

      // Cancelling something that is no longer running is a plain "no".
      expect((await call("POST", env(`/console/runs/${row.id}/cancel`), human)).json).toEqual({ cancelled: false });
    });
  });

  describe("restarts and interrupted work", () => {
    it("a graceful shutdown mid-command ends the command and leaves an honest record — then a restarted API works", async () => {
      const pidFile = marker("shutdown.pid");
      const running = call("POST", env("/console/exec"), human, { deviceName: "web-1", command: `echo $$ > ${pidFile}; exec sleep 300`, timeoutMs: 120_000 }).catch((error: unknown) => ({ failed: error }));
      expect(await waitUntil(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").trim().length > 0, 10_000)).toBe(true);
      const pid = Number(readFileSync(pidFile, "utf8").trim());
      const row = await prisma.infraCommandRun.findFirstOrThrow({ where: { status: "RUNNING" }, orderBy: { createdAt: "desc" } });

      await app.close();
      await running;

      expect((await prisma.infraCommandRun.findUniqueOrThrow({ where: { id: row.id } })).status).toBe("CANCELLED");
      expect(await waitUntil(() => !processExists(pid), 5_000)).toBe(true);

      ({ app, origin } = await bootStackApp(prisma));
      // The session survived the restart (it lives in the database), and commands run again.
      expect((await call("POST", env("/console/exec"), human, { deviceName: "web-1", command: "echo back" })).json).toMatchObject({ status: "SUCCEEDED", stdout: "back\n" });
    });

    it("a run that was in flight when the API died is marked INTERRUPTED by the next start — never left RUNNING, never guessed as succeeded or failed", async () => {
      const hourAgo = new Date(Date.now() - 3_600_000);
      const lost = await prisma.infraCommandRun.create({
        data: { environmentId: envId, deviceId, targetLabel: "web-1", command: "long-migration.sh", status: "RUNNING", requestedBy: "user:crashed", startedAt: hourAgo, createdAt: hourAgo, timeoutMs: 300_000 },
      });
      const stillInsideItsWindow = await prisma.infraCommandRun.create({
        data: { environmentId: envId, deviceId, targetLabel: "web-1", command: "recent.sh", status: "RUNNING", requestedBy: "user:other-instance", startedAt: new Date(), timeoutMs: 300_000 },
      });

      // A crash leaves no chance to clean up: simulate it by starting a fresh API over the same database.
      await app.close();
      ({ app, origin } = await bootStackApp(prisma));

      expect(await waitUntil(async () => (await prisma.infraCommandRun.findUniqueOrThrow({ where: { id: lost.id } })).status === "INTERRUPTED", 10_000)).toBe(true);
      const row = await prisma.infraCommandRun.findUniqueOrThrow({ where: { id: lost.id } });
      expect(row.stderr).toContain("not known whether the command completed");
      expect(row.finishedAt).not.toBeNull();
      // One that could still be running elsewhere is left alone until its own time is up.
      expect((await prisma.infraCommandRun.findUniqueOrThrow({ where: { id: stillInsideItsWindow.id } })).status).toBe("RUNNING");
      expect(await prisma.infraAuditLogEntry.count({ where: { action: "console.exec.interrupted" } })).toBe(1);

      // The history shows it for what it is.
      const history = await call("GET", env("/console/runs?limit=500"), human);
      expect((history.json as unknown as { id: string; status: string }[]).find((run) => run.id === lost.id)?.status).toBe("INTERRUPTED");

      await prisma.infraCommandRun.update({ where: { id: stillInsideItsWindow.id }, data: { startedAt: hourAgo } });
      expect(await app.get(CommandExecutionService).reconcileInterrupted()).toBe(1);
    });

    it("an approval that was pending across a restart is still bound, still expires, and still runs once", async () => {
      const id = await propose(`echo survived >> ${marker("across-restart")}`);

      await app.close();
      ({ app, origin } = await bootStackApp(prisma));

      const approved = await approve(id);
      expect(approved.json).toMatchObject({ status: "executed", isError: false });
      expect(lines("across-restart")).toEqual(["survived"]);
    });

    it("a client that gives up on its request does not stop the command's record from being completed", async () => {
      const abort = new AbortController();
      const request = fetch(`${origin}${env("/console/exec")}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...human },
        body: JSON.stringify({ deviceName: "web-1", command: `sleep 1; echo finished >> ${marker("abandoned")}` }),
        signal: abort.signal,
      }).catch(() => undefined);
      await waitUntil(async () => (await prisma.infraCommandRun.count({ where: { status: "RUNNING" } })) === 1, 5_000);
      abort.abort(); // the browser tab closed
      await request;

      expect(await waitUntil(() => lines("abandoned").length === 1, 10_000)).toBe(true);
      expect(await waitUntil(async () => (await prisma.infraCommandRun.count({ where: { status: "RUNNING" } })) === 0, 10_000)).toBe(true);
      const row = await prisma.infraCommandRun.findFirstOrThrow({ where: { command: { contains: "abandoned" } }, orderBy: { createdAt: "desc" } });
      expect(row.status).toBe("SUCCEEDED");
    });
  });

  describe("the live-validation script (test/live/live-validation.mjs)", () => {
    it("pointed at this stack, passes every check it can perform and skips — never passes — the ones it cannot", async () => {
      const reportPath = join(target.dir, "live-report.json");
      const child = spawn(process.execPath, [join(__dirname, "../../test/live/live-validation.mjs")], {
        env: {
          PATH: process.env.PATH ?? "",
          TRACE_URL: origin,
          TRACE_EMAIL: "operator@example.test",
          TRACE_PASSWORD: "correct horse battery staple 42",
          TRACE_MCP_TOKEN: MCP_TOKEN,
          TRACE_ENV: "exec-stack",
          LIVE_SSH_DEVICE: "web-1",
          LIVE_DESTRUCTIVE: "yes",
          LIVE_REPORT: reportPath,
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let output = "";
      child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
      child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));
      const exitCode = await new Promise<number | null>((resolve) => child.once("exit", resolve));

      const report = JSON.parse(readFileSync(reportPath, "utf8")) as { counts: Record<string, number>; results: { id: string; status: string; detail: string }[] };
      const statusOf = Object.fromEntries(report.results.map((result) => [result.id, result.status]));
      expect({ exitCode, statusOf, output: exitCode === 0 ? "" : output }).toEqual({
        exitCode: 0,
        statusOf: {
          L1: "PASS", // signs in as a person; token is the agent
          L2: "PASS", // agent refused the human-only operations
          L3: "SKIP", // no venya executor here …
          L4: "SKIP",
          L5: "SKIP",
          L6: "SKIP",
          L7: "SKIP",
          L8: "SKIP",
          L9: "PASS", // direct SSH against the real sshd
          L10: "PASS",
          L11: "PASS",
          L12: "PASS",
          L13: "PASS",
          L14: "SKIP", // … and no hypervisor
        },
        output: "",
      });
      // It restored what it changed, and never printed a credential.
      expect((await prisma.infraDevice.findUniqueOrThrow({ where: { id: deviceId } })).managementPort).toBe(target.port);
      expect(output).not.toContain(MCP_TOKEN);
      expect(output).not.toContain("correct horse battery staple 42");
      expect(readFileSync(reportPath, "utf8")).not.toContain(MCP_TOKEN);
    });
  });
});
