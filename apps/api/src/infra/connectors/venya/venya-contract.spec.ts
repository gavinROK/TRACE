import { execFileSync } from "node:child_process";
import {
  NodeVenyaHttpClient,
  VenyaApiError,
  VenyaClient,
  VenyaSessionExpiredError,
  type VenyaHttpClient,
  type VenyaHttpResponse,
  type VenyaRequestOptions,
} from "./venya-client";
import { VenyaConnector } from "./venya-connector";
import { VenyaSessionRegistry } from "./venya-session.registry";
import { InfraManagementProtocol, InfraOnlineState } from "@prisma/client";

/**
 * CONTRACT TESTS — TRACE's real client, real transport and real session
 * registry against venya's REAL server code (its own FastAPI app and
 * PostgreSQL schema, unmodified), started by test/venya-contract/run.sh.
 *
 * What this proves: the request/response shapes, status codes, token
 * rotation, idle-expiry revival, hard cap, and revocation behave on the
 * wire the way TRACE's code assumes.
 *
 * What it does NOT prove: anything about a venya executor (none is
 * running — it needs /dev/kvm), command execution, secret injection or
 * redaction, or a real hardware-key login. The session used here is
 * created through venya's own SessionManager on a throwaway database.
 *
 * Skipped unless VENYA_CONTRACT_URL is set, so `npm test` is unaffected.
 */
const URL_BASE = process.env.VENYA_CONTRACT_URL;
const describeContract = URL_BASE ? describe : describe.skip;

function fixture(...args: string[]): Record<string, unknown> {
  const out = execFileSync(process.env.VENYA_CONTRACT_PY as string, [process.env.VENYA_CONTRACT_HARNESS as string, "fixture", ...args], {
    cwd: process.env.VENYA_CONTRACT_SRC,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  return JSON.parse(out.trim().split("\n").pop() as string) as Record<string, unknown>;
}

/** The real transport, with a tally of what actually went over the wire. */
class CountingTransport implements VenyaHttpClient {
  readonly calls: string[] = [];
  private readonly real = new NodeVenyaHttpClient();
  request(method: string, url: string, headers: Record<string, string>, body?: string, options?: VenyaRequestOptions): Promise<VenyaHttpResponse> {
    this.calls.push(`${method} ${new URL(url).pathname}`);
    return this.real.request(method, url, headers, body, options);
  }
  count(entry: string): number {
    return this.calls.filter((call) => call === entry).length;
  }
}

const REFRESH = "POST /api/v1/auth/refresh";

describeContract("venya contract (real venya server, no executor, fixture-created session)", () => {
  // Each fixture call starts a Python process against venya's database.
  jest.setTimeout(90_000);
  const base = URL_BASE as string;
  const newSession = (user = "alice") => {
    const created = fixture("session", user);
    return { id: String(created.session_id), token: String(created.access_token) };
  };
  const clientFor = (token: string, hooks: { rotated?: string[]; expired?: { count: number } } = {}) => {
    const http = new CountingTransport();
    const client = new VenyaClient({
      serverUrl: base,
      accessToken: token,
      http,
      onTokenRotated: (next, previous) => hooks.rotated?.push(`${previous}->${next}`),
      onSessionExpired: () => {
        if (hooks.expired) hooks.expired.count += 1;
      },
    });
    return { client, http };
  };
  const rawStatus = async (token: string) => (await new NodeVenyaHttpClient().request("GET", `${base}/api/v1/executors`, { Authorization: `Bearer ${token}` })).status;

  beforeAll(async () => {
    fixture("reset");
    fixture("user", "alice", "read-write");
    fixture("user", "bob", "read");
    fixture("executor", "web-1", "online");
    fixture("executor", "db-1", "offline");
    fixture("executor", "old-1", "revoked");

    // A secret, created the way venya's own CLI does it — through the API.
    const { token } = newSession();
    const transport = new NodeVenyaHttpClient();
    const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
    const active = JSON.parse((await transport.request("GET", `${base}/api/v1/key-versions/active`, headers)).body) as { key_version_id: string };
    const created = await transport.request(
      "POST",
      `${base}/api/v1/secrets`,
      headers,
      JSON.stringify({
        key: "web3-ssh",
        value: "throwaway-contract-value",
        roles: ["contract-read-write"],
        key_version_id: active.key_version_id,
        metadata: { purpose: "ssh_login", username: "admin", executor: "web-1" },
      }),
    );
    if (created.status >= 300) throw new Error(`could not create the contract secret: ${created.status} ${created.body}`);
  });

  describe("shapes", () => {
    it("parses venya's executor list exactly as TRACE models it", async () => {
      const executors = await clientFor(newSession().token).client.listExecutors();

      const byId = Object.fromEntries(executors.map((executor) => [executor.id, executor]));
      expect(Object.keys(byId).sort()).toEqual(["db-1", "old-1", "web-1"]);
      expect(byId["web-1"]).toMatchObject({ hostname: "web-1", online: true, status: "active", version: expect.any(String) });
      expect(typeof byId["web-1"].last_heartbeat).toBe("string");
      expect(byId["db-1"]).toMatchObject({ online: false, status: "active" });
      expect(byId["old-1"]).toMatchObject({ online: false, status: "revoked" });
    });

    it("identifies one core however its URL is spelled", async () => {
      const spelled = base.replace("127.0.0.1", "127.0.0.1").replace("http://", "HTTP://") + "/";
      const client = new VenyaClient({ serverUrl: spelled, accessToken: newSession().token });

      expect(client.getServerUrl()).toBe(base);
      expect((await client.listExecutors()).length).toBe(3);
    });

    it("parses venya's secret list — metadata only, with a numeric id — and no value anywhere in the response", async () => {
      const { client, http } = clientFor(newSession().token);
      const secrets = await client.listSecrets();

      expect(secrets).toEqual([{ id: expect.any(Number), key: "web3-ssh", purpose: "ssh_login", username: "admin", executor: "web-1" }]);
      const raw = await new NodeVenyaHttpClient().request("GET", `${base}/api/v1/secrets`, { Authorization: `Bearer ${client.getAccessToken()}` });
      expect(raw.body).not.toContain("throwaway-contract-value");
      expect(http.count("GET /api/v1/secrets")).toBe(1);
    });
  });

  describe("session lifecycle", () => {
    it("revives an idle-expired session by refreshing once, and venya really does kill the old token", async () => {
      const session = newSession();
      const rotated: string[] = [];
      const { client, http } = clientFor(session.token, { rotated });
      fixture("idle-session", session.id);

      const executors = await client.listExecutors();

      expect(executors.length).toBe(3);
      expect(http.count(REFRESH)).toBe(1);
      expect(rotated).toEqual([`${session.token}->${client.getAccessToken()}`]);
      expect(client.getAccessToken()).not.toBe(session.token);
      expect(await rawStatus(session.token)).toBe(401);
      expect(await rawStatus(client.getAccessToken())).toBe(200);
    });

    it("refreshes exactly once when several requests hit an idle-expired session together — and every one of them succeeds", async () => {
      const session = newSession();
      const { client, http } = clientFor(session.token);
      fixture("idle-session", session.id);

      // Uncached on purpose (each is its own request); kept under venya's
      // database pool size so the test measures TRACE, not venya's pool.
      const results = await Promise.all(Array.from({ length: 6 }, () => client.listExecutors()));

      expect(results.every((executors) => executors.length === 3)).toBe(true);
      expect(http.count(REFRESH)).toBe(1);
      expect(http.count("GET /api/v1/executors")).toBe(12); // six refused, six retried
    });

    it("turns a burst of health-style reads into a single request to venya", async () => {
      const { client, http } = clientFor(newSession().token);

      const results = await Promise.all(Array.from({ length: 40 }, () => client.listExecutors({ maxAgeMs: 5_000 })));

      expect(results.every((executors) => executors.length === 3)).toBe(true);
      expect(http.count("GET /api/v1/executors")).toBe(1);
    });

    it("shows why a session must have exactly one holder: a second, independent client is stranded by the first one's refresh", async () => {
      const session = newSession();
      const first = clientFor(session.token);
      const second = clientFor(session.token);
      fixture("idle-session", session.id);

      await first.client.listExecutors();

      await expect(second.client.listExecutors()).rejects.toBeInstanceOf(VenyaSessionExpiredError);
      // …while the session itself is alive and well under the first holder's token.
      expect((await first.client.listExecutors()).length).toBe(3);
    });

    it("gives every caller in the process the one shared client, and writes the renewed token into the session's row", async () => {
      const session = newSession();
      const row = { accessToken: session.token };
      const store = {
        updatePayloadField: jest.fn(async (_id: string, _field: string, value: string) => {
          row.accessToken = value;
          return true;
        }),
        readPayloadField: jest.fn(async () => row.accessToken),
      };
      const registry = new VenyaSessionRegistry(store as never);
      const connection = () => ({ serverUrl: base, accessToken: row.accessToken, credentialId: "cred-contract-1" });
      const live = registry.clientFor(connection());
      fixture("idle-session", session.id);

      await Promise.all(Array.from({ length: 6 }, () => registry.clientFor(connection()).listExecutors()));
      await registry.flush();

      const renewed = live.getAccessToken();
      expect(renewed).not.toBe(session.token);
      expect(store.updatePayloadField).toHaveBeenCalledTimes(1);
      expect(store.updatePayloadField).toHaveBeenCalledWith("cred-contract-1", "accessToken", renewed);
      expect(row.accessToken).toBe(renewed);
      // A caller that read the row before the write, and one that read it after, both get the live client.
      expect(registry.clientFor({ serverUrl: base, accessToken: session.token, credentialId: "cred-contract-1" })).toBe(live);
      expect(registry.clientFor(connection())).toBe(live);
    });

    it("lets two TRACE processes share one stored session: the one whose token was rotated away picks up the other's from the row", async () => {
      const session = newSession();
      const row = { accessToken: session.token }; // the shared database row
      const store = {
        updatePayloadField: jest.fn(async (_id: string, _field: string, value: string) => {
          row.accessToken = value;
          return true;
        }),
        readPayloadField: jest.fn(async () => row.accessToken),
      };
      const processA = new VenyaSessionRegistry(store as never);
      const processB = new VenyaSessionRegistry(store as never);
      const stored = { serverUrl: base, accessToken: session.token, credentialId: "cred-contract-2" };
      const a = processA.clientFor(stored);
      const b = processB.clientFor(stored);
      fixture("idle-session", session.id);

      await a.listExecutors(); // A renews: venya kills the token B is holding
      await processA.flush();
      expect(row.accessToken).toBe(a.getAccessToken());

      // B still holds the dead token. Its refresh is refused — and instead of
      // declaring the session expired it re-reads the row and carries on.
      expect((await b.listExecutors()).length).toBe(3);
      expect(b.getAccessToken()).toBe(a.getAccessToken());
    });

    it("stops at venya's hard cap: refresh is refused, the session is reported expired once, and TRACE stops calling venya", async () => {
      const session = newSession();
      const expired = { count: 0 };
      const { client, http } = clientFor(session.token, { expired });
      fixture("age-session", session.id, "15000"); // older than the 4h cap

      await expect(client.listExecutors()).rejects.toBeInstanceOf(VenyaSessionExpiredError);
      const callsAfterExpiry = http.calls.length;
      await expect(client.listExecutors()).rejects.toBeInstanceOf(VenyaSessionExpiredError);
      await expect(client.createSession("web-1")).rejects.toBeInstanceOf(VenyaSessionExpiredError);

      expect(expired.count).toBe(1);
      expect(http.count(REFRESH)).toBe(1);
      expect(http.calls.length).toBe(callsAfterExpiry);
    });

    it("treats a session revoked inside venya as expired", async () => {
      const session = newSession();
      const { client } = clientFor(session.token);
      expect((await client.listExecutors()).length).toBe(3);
      fixture("revoke-session", session.id);

      await expect(client.listExecutors()).rejects.toBeInstanceOf(VenyaSessionExpiredError);
    });

    it("rejects a token venya never issued", async () => {
      await expect(clientFor("never-issued-token").client.listExecutors()).rejects.toBeInstanceOf(VenyaSessionExpiredError);
    });
  });

  describe("authorization and errors, as venya reports them", () => {
    it("lets a read-only venya user list, and surfaces venya's refusal when that user tries to start an execution session", async () => {
      const { client } = clientFor(newSession("bob").token);
      expect((await client.listExecutors()).length).toBe(3);

      const error = await client.createSession("web-1").catch((e: unknown) => e);

      expect(error).toBeInstanceOf(VenyaApiError);
      expect((error as VenyaApiError).status).toBe(403);
      expect((error as VenyaApiError).detail).toMatch(/permission/i);
    });

    it("surfaces venya's own message for an unknown executor and an unknown secret", async () => {
      const { client } = clientFor(newSession().token);

      await expect(client.createSession("ghost")).rejects.toMatchObject({ status: 404, detail: "Executor not found" });
      await expect(client.createSession("web-1", ["no-such-secret"])).rejects.toMatchObject({ status: 404, detail: expect.stringContaining("no-such-secret") });
    });

    it("turns venya's request-validation errors into a readable message", async () => {
      const { client } = clientFor(newSession().token);

      const error = await client.execute("web-1", "", "/usr/bin/uname -a").catch((e: unknown) => e);

      expect(error).toBeInstanceOf(VenyaApiError);
      expect((error as VenyaApiError).status).toBeGreaterThanOrEqual(400);
      expect((error as VenyaApiError).detail).not.toMatch(/^\[?\{/); // not a raw JSON dump
    });

    it("creates an execution session, and reports a relay failure as an error — never as a command result", async () => {
      const { client } = clientFor(newSession().token);
      const sessionId = await client.createSession("web-1");
      expect(sessionId).toMatch(/^[0-9a-f-]{36}$/);

      // No executor exists behind "web-1", so venya cannot relay.
      const error = await client.execute("web-1", sessionId, "/usr/bin/uname -a", { timeoutMs: 20_000 }).catch((e: unknown) => e);

      expect(error).toBeInstanceOf(VenyaApiError);
      expect((error as VenyaApiError).status).toBeGreaterThanOrEqual(500);
    });
  });

  describe("the connector on top of it", () => {
    const connectorFor = (token: string) => {
      const registry = new VenyaSessionRegistry({ updatePayloadField: jest.fn().mockResolvedValue(true), readPayloadField: jest.fn().mockResolvedValue(undefined) } as never);
      const credential = { protocol: InfraManagementProtocol.VENYA_AGENT, payload: { serverUrl: base, accessToken: token } };
      const target = (host: string) => ({ deviceId: `dev-${host}`, host, credential });
      return { connector: new VenyaConnector(registry), target };
    };

    it("reports health from venya's real heartbeat data", async () => {
      const { connector, target } = connectorFor(newSession().token);

      expect((await connector.getHealth(target("web-1") as never)).onlineState).toBe(InfraOnlineState.ONLINE);
      expect(await connector.getHealth(target("db-1") as never)).toMatchObject({ onlineState: InfraOnlineState.OFFLINE, detail: expect.stringContaining("no heartbeat since") });
      expect(await connector.getHealth(target("old-1") as never)).toMatchObject({ onlineState: InfraOnlineState.OFFLINE, detail: expect.stringContaining("revoked") });
      expect((await connector.getHealth(target("ghost") as never)).onlineState).toBe(InfraOnlineState.UNKNOWN);
    });

    it("reports UNKNOWN — not OFFLINE — once the session is past venya's cap", async () => {
      const session = newSession();
      const { connector, target } = connectorFor(session.token);
      fixture("age-session", session.id, "15000");

      const health = await connector.getHealth(target("web-1") as never);

      expect(health.onlineState).toBe(InfraOnlineState.UNKNOWN);
      expect(health.detail).toMatch(/re-authenticate/);
    });

    it("lets a command that venya cannot deliver fail loudly instead of inventing output", async () => {
      const { connector, target } = connectorFor(newSession().token);

      await expect(connector.executeCommand(target("web-1") as never, "/usr/bin/uname -a", { timeoutMs: 20_000 })).rejects.toBeInstanceOf(VenyaApiError);
    });

    it("sends nothing to an executor venya has revoked, or to one that doesn't exist", async () => {
      const { connector, target } = connectorFor(newSession().token);

      await expect(connector.executeCommand(target("old-1") as never, "/usr/bin/id", { timeoutMs: 20_000 })).rejects.toThrow(/revoked in venya/);
      await expect(connector.executeCommand(target("ghost") as never, "/usr/bin/id", { timeoutMs: 20_000 })).rejects.toThrow(/not registered/);
    });
  });
});
