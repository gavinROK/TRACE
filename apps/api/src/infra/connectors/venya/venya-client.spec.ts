import {
  assertSafeServerUrl,
  canonicalServerUrl,
  VenyaAbortedError,
  VenyaApiError,
  VenyaClient,
  VenyaConfigError,
  VenyaSessionExpiredError,
  VenyaTimeoutError,
  VenyaUnreachableError,
  type VenyaHttpClient,
  type VenyaHttpResponse,
} from "./venya-client";

const json = (status: number, body: unknown): VenyaHttpResponse => ({ status, body: JSON.stringify(body) });

/**
 * A tiny in-memory model of the parts of venya's session behaviour the
 * client depends on (see core/iam/session_manager.py): one live access
 * token; API calls 401 once the access token has expired; refresh
 * accepts ONLY the current token, rotates it, and invalidates the old
 * one; past the hard cap refresh itself 401s.
 */
class FakeVenya implements VenyaHttpClient {
  currentToken = "tok1";
  accessExpired = false;
  hardCapReached = false;
  refreshCalls = 0;
  private issued = 1;
  calls: { method: string; path: string; token: string; body?: string }[] = [];
  /** Optional per-path override, checked before the default behaviour. */
  override?: (path: string) => VenyaHttpResponse | Error | undefined;

  async request(method: string, url: string, headers: Record<string, string>, body?: string): Promise<VenyaHttpResponse> {
    const path = url.replace("https://core", "");
    const token = (headers.Authorization ?? "").replace("Bearer ", "");
    this.calls.push({ method, path, token, body });
    // Yield once so concurrent callers genuinely interleave.
    await Promise.resolve();

    const overridden = this.override?.(path);
    if (overridden instanceof Error) throw overridden;
    if (overridden) return overridden;

    if (path === "/api/v1/auth/refresh") {
      this.refreshCalls++;
      if (this.hardCapReached || token !== this.currentToken) return json(401, { detail: "Invalid token" });
      this.currentToken = `tok${++this.issued}`;
      this.accessExpired = false;
      return json(200, { access_token: this.currentToken });
    }
    if (token !== this.currentToken || this.accessExpired) return json(401, { detail: "expired" });

    if (path === "/api/v1/executors") {
      return json(200, { executors: [{ id: "web-1", hostname: "web-1", online: true, last_heartbeat: "t", status: "active" }] });
    }
    if (path === "/api/v1/secrets") {
      return json(200, {
        secrets: [{ id: 7, key: "web3-ssh", created_by: "admin", role_names: ["user"], metadata: { purpose: "ssh_login", username: "bot", executor: "web-1" } }],
      });
    }
    if (path === "/api/v1/executors/sessions") return json(201, { session_id: "sess-1", executor_id: "web-1" });
    if (path.endsWith("/execute")) return json(200, { exit_code: 0, stdout: "Linux web-1", stderr: "", masked_count: 2 });
    return json(404, { detail: "not found" });
  }
}

const clientFor = (venya: FakeVenya, extra: Partial<ConstructorParameters<typeof VenyaClient>[0]> = {}) =>
  new VenyaClient({ serverUrl: "https://core/", accessToken: "tok1", http: venya, ...extra });

describe("VenyaClient", () => {
  it("lists executors with the bearer token against the client-facing API", async () => {
    const venya = new FakeVenya();
    const executors = await clientFor(venya).listExecutors();

    expect(executors).toEqual([{ id: "web-1", hostname: "web-1", online: true, last_heartbeat: "t", status: "active", version: null }]);
    expect(venya.calls[0]).toMatchObject({ method: "GET", path: "/api/v1/executors", token: "tok1" });
  });

  it("returns secret METADATA only — never anything resembling a value", async () => {
    const venya = new FakeVenya();
    const secrets = await clientFor(venya).listSecrets();

    expect(secrets).toEqual([{ id: 7, key: "web3-ssh", purpose: "ssh_login", username: "bot", executor: "web-1" }]);
  });

  it("refreshes on 401, retries with the rotated token, and reports the rotation", async () => {
    const venya = new FakeVenya();
    venya.accessExpired = true;
    const rotations: [string, string][] = [];
    const client = clientFor(venya, { onTokenRotated: (next, previous) => rotations.push([next, previous]) });

    await client.listExecutors();

    expect(rotations).toEqual([["tok2", "tok1"]]);
    expect(client.getAccessToken()).toBe("tok2");
    expect(venya.calls.map((c) => `${c.path} ${c.token}`)).toEqual([
      "/api/v1/executors tok1",
      "/api/v1/auth/refresh tok1",
      "/api/v1/executors tok2",
    ]);
  });

  it("refreshes ONCE for concurrent requests (venya invalidates the old token on rotation)", async () => {
    const venya = new FakeVenya();
    venya.accessExpired = true;
    const client = clientFor(venya);

    const [a, b, c] = await Promise.all([client.listExecutors(), client.listExecutors(), client.listSecrets()]);

    expect(venya.refreshCalls).toBe(1); // a second refresh with the superseded token would have 401'd
    expect(a).toHaveLength(1);
    expect(b).toHaveLength(1);
    expect(c).toHaveLength(1);
  });

  it("fails closed when venya refuses to renew (hard cap): expired, reported once, no further network calls", async () => {
    const venya = new FakeVenya();
    venya.accessExpired = true;
    venya.hardCapReached = true;
    const onSessionExpired = jest.fn();
    const client = clientFor(venya, { onSessionExpired });

    await expect(client.listExecutors()).rejects.toBeInstanceOf(VenyaSessionExpiredError);
    const callsAfterExpiry = venya.calls.length;
    await expect(client.listExecutors()).rejects.toBeInstanceOf(VenyaSessionExpiredError);

    expect(onSessionExpired).toHaveBeenCalledTimes(1);
    expect(venya.calls.length).toBe(callsAfterExpiry); // dead session short-circuits locally
  });

  it("does NOT declare the session expired when the refresh merely could not reach venya", async () => {
    const venya = new FakeVenya();
    venya.accessExpired = true;
    venya.override = (path) => (path === "/api/v1/auth/refresh" ? new Error("ECONNRESET") : undefined);
    const onSessionExpired = jest.fn();
    const client = clientFor(venya, { onSessionExpired });

    await expect(client.listExecutors()).rejects.toBeInstanceOf(VenyaUnreachableError);
    expect(onSessionExpired).not.toHaveBeenCalled();

    // Network recovers: the same client and token still work.
    venya.override = undefined;
    await expect(client.listExecutors()).resolves.toHaveLength(1);
  });

  it("does not declare the session expired on a non-401 refresh failure", async () => {
    const venya = new FakeVenya();
    venya.accessExpired = true;
    venya.override = (path) => (path === "/api/v1/auth/refresh" ? json(503, { detail: "Core not initialized" }) : undefined);
    const onSessionExpired = jest.fn();

    await expect(clientFor(venya, { onSessionExpired }).listExecutors()).rejects.toMatchObject({ name: "VenyaApiError", status: 503 });
    expect(onSessionExpired).not.toHaveBeenCalled();
  });

  it("runs a command as venya's two-step flow, naming secrets but never carrying their values", async () => {
    const venya = new FakeVenya();
    const result = await clientFor(venya).runCommand("web-1", "/usr/bin/uname -a", ["web3-ssh"]);

    expect(result).toEqual({ exit_code: 0, stdout: "Linux web-1", stderr: "", masked_count: 2 });
    expect(venya.calls[0]).toMatchObject({ path: "/api/v1/executors/sessions" });
    expect(JSON.parse(venya.calls[0].body ?? "{}")).toEqual({ executor_id: "web-1", secret_keys: ["web3-ssh"] });
    expect(venya.calls[1]).toMatchObject({ path: "/api/v1/executors/web-1/execute" });
    expect(JSON.parse(venya.calls[1].body ?? "{}")).toEqual({ session_id: "sess-1", command: "/usr/bin/uname -a" });
  });

  it("maps a non-401 error to VenyaApiError carrying venya's detail", async () => {
    const venya = new FakeVenya();
    venya.override = () => json(503, { detail: "execution failed" });

    await expect(clientFor(venya).listExecutors()).rejects.toMatchObject({ name: "VenyaApiError", status: 503, detail: "execution failed" });
    expect(VenyaApiError).toBeDefined();
  });

  it("wraps a transport failure as VenyaUnreachableError and passes timeout/cancel through untouched", async () => {
    const venya = new FakeVenya();

    venya.override = () => new Error("ECONNREFUSED");
    await expect(clientFor(venya).listExecutors()).rejects.toBeInstanceOf(VenyaUnreachableError);

    venya.override = () => new VenyaTimeoutError(5);
    await expect(clientFor(venya).listExecutors()).rejects.toBeInstanceOf(VenyaTimeoutError);

    venya.override = () => new VenyaAbortedError();
    await expect(clientFor(venya).listExecutors()).rejects.toBeInstanceOf(VenyaAbortedError);
  });
});

describe("VenyaClient — hardening found by review and by running against venya's real server", () => {
  it("accepts a renewed token on any 2xx, not only 200", async () => {
    const venya = new FakeVenya();
    venya.accessExpired = true;
    venya.override = (path) => (path === "/api/v1/auth/refresh" ? ((venya.currentToken = "tok-created"), (venya.accessExpired = false), json(201, { access_token: "tok-created" })) : undefined);
    const client = clientFor(venya);

    await client.listExecutors();

    expect(client.getAccessToken()).toBe("tok-created");
  });

  it("never lets a renewal reply — which can carry a token — into an error message", async () => {
    const venya = new FakeVenya();
    venya.accessExpired = true;
    venya.override = (path) => (path === "/api/v1/auth/refresh" ? json(500, { access_token: "leaked-token-value", detail: "leaked-token-value" }) : undefined);

    const error = (await clientFor(venya).listExecutors().catch((e: unknown) => e)) as VenyaApiError;

    expect(error).toBeInstanceOf(VenyaApiError);
    expect(error.status).toBe(500);
    expect(error.message).not.toContain("leaked-token-value");
  });

  it("scrubs any token it has held out of error text, whoever put it there", async () => {
    const venya = new FakeVenya();
    venya.override = (path) => (path === "/api/v1/secrets" ? json(400, { detail: "bad request for bearer tok1-long-enough-to-scrub" }) : undefined);
    venya.currentToken = "tok1-long-enough-to-scrub";
    const client = clientFor(venya, { accessToken: "tok1-long-enough-to-scrub" });

    const apiError = (await client.listSecrets().catch((e: unknown) => e)) as VenyaApiError;
    expect(apiError.message).not.toContain("tok1-long-enough-to-scrub");
    expect(apiError.message).toContain("[venya token]");

    venya.override = () => new Error("socket hang up while sending tok1-long-enough-to-scrub");
    const netError = (await client.listSecrets().catch((e: unknown) => e)) as VenyaUnreachableError;
    expect(netError.message).not.toContain("tok1-long-enough-to-scrub");
  });

  it("bounds how much of venya's error text it carries", async () => {
    const venya = new FakeVenya();
    venya.override = (path) => (path === "/api/v1/secrets" ? json(500, { detail: "x".repeat(5_000_000) }) : undefined);

    const error = (await clientFor(venya).listSecrets().catch((e: unknown) => e)) as VenyaApiError;

    expect(error.detail.length).toBeLessThanOrEqual(500);
  });

  it("turns a request-validation reply into a readable message, without echoing the request back", async () => {
    const venya = new FakeVenya();
    venya.override = (path) =>
      path.endsWith("/execute")
        ? json(422, { detail: [{ type: "missing", loc: ["body", "session_id"], msg: "Field required", input: { command: "/usr/bin/id --with secret-looking-arg" } }] })
        : undefined;

    const error = (await clientFor(venya).execute("web-1", "", "/usr/bin/id").catch((e: unknown) => e)) as VenyaApiError;

    expect(error.detail).toBe("invalid request — session_id: Field required");
  });

  it("refuses to treat a server that doesn't answer like venya as a venya core", async () => {
    const venya = new FakeVenya();
    venya.override = (path) => (path === "/api/v1/executors" ? json(200, { hello: "I am some other JSON API" }) : undefined);

    const error = (await clientFor(venya).listExecutors().catch((e: unknown) => e)) as VenyaApiError;

    expect(error).toBeInstanceOf(VenyaApiError);
    expect(error.message).toMatch(/did not answer like a venya core/);
  });

  describe("before calling a session over, it asks whoever stores it for a newer token", () => {
    it("adopts a token another holder obtained, and carries on", async () => {
      const venya = new FakeVenya();
      venya.currentToken = "renewed-elsewhere"; // another process already rotated tok1 away
      const recoverToken = jest.fn().mockResolvedValue("renewed-elsewhere");
      const expired = jest.fn();
      const client = clientFor(venya, { recoverToken, onSessionExpired: expired });

      const executors = await client.listExecutors();

      expect(executors).toHaveLength(1);
      expect(recoverToken).toHaveBeenCalledWith("tok1");
      expect(client.getAccessToken()).toBe("renewed-elsewhere");
      expect(expired).not.toHaveBeenCalled();
    });

    it("still ends the session when there is nothing newer — or only a token it already held", async () => {
      const venya = new FakeVenya();
      venya.hardCapReached = true;
      venya.accessExpired = true;

      await expect(clientFor(venya, { recoverToken: jest.fn().mockResolvedValue(undefined) }).listExecutors()).rejects.toBeInstanceOf(VenyaSessionExpiredError);
      await expect(clientFor(venya, { recoverToken: jest.fn().mockResolvedValue("tok1") }).listExecutors()).rejects.toBeInstanceOf(VenyaSessionExpiredError);
      await expect(clientFor(venya, { recoverToken: jest.fn().mockRejectedValue(new Error("db down")) }).listExecutors()).rejects.toBeInstanceOf(VenyaSessionExpiredError);
    });
  });

  it("says the session was lost during renewal — not merely 'expired' — when a renewal's reply never arrived", async () => {
    const venya = new FakeVenya();
    venya.accessExpired = true;
    let dropReply = true;
    venya.override = (path) => {
      if (path !== "/api/v1/auth/refresh" || !dropReply) return undefined;
      dropReply = false;
      venya.currentToken = "rotated-but-never-delivered"; // venya did rotate; TRACE never saw it
      return new Error("socket hang up");
    };
    const client = clientFor(venya);

    await expect(client.listExecutors()).rejects.toBeInstanceOf(VenyaUnreachableError);
    const second = (await client.listExecutors().catch((e: unknown) => e)) as Error;

    expect(second).toBeInstanceOf(VenyaSessionExpiredError);
    expect(second.message).toMatch(/lost while it was being renewed/);
    // …and it keeps saying so.
    expect(((await client.listExecutors().catch((e: unknown) => e)) as Error).message).toMatch(/lost while it was being renewed/);
  });

  describe("sharing one executor list", () => {
    it("makes one request for callers that accept a recent list, and serves the next ones from it", async () => {
      const venya = new FakeVenya();
      const client = clientFor(venya);

      await Promise.all(Array.from({ length: 20 }, () => client.listExecutors({ maxAgeMs: 5_000 })));
      await client.listExecutors({ maxAgeMs: 5_000 });

      expect(venya.calls.filter((call) => call.path === "/api/v1/executors")).toHaveLength(1);
    });

    it("always asks venya when the caller wants a fresh answer", async () => {
      const venya = new FakeVenya();
      const client = clientFor(venya);

      await client.listExecutors({ maxAgeMs: 5_000 });
      await client.listExecutors();
      await client.listExecutors({ maxAgeMs: 0 });

      expect(venya.calls.filter((call) => call.path === "/api/v1/executors")).toHaveLength(3);
    });

    it("does not let one caller's cancel take the shared fetch down with it", async () => {
      const venya = new FakeVenya();
      const client = clientFor(venya);
      const controller = new AbortController();

      const cancelling = client.listExecutors({ maxAgeMs: 5_000, signal: controller.signal });
      const other = client.listExecutors({ maxAgeMs: 5_000 });
      controller.abort();

      expect(await other).toHaveLength(1);
      expect(await cancelling).toHaveLength(1);
    });
  });

  it("holds every step of a request — including a renewal — to the caller's one deadline", async () => {
    const venya = new FakeVenya();
    venya.accessExpired = true;
    const slow: VenyaHttpClient = {
      request: async (method, url, headers, body) => {
        if (url.endsWith("/auth/refresh")) await new Promise((resolve) => setTimeout(resolve, 400));
        return venya.request(method, url, headers, body);
      },
    };
    const client = new VenyaClient({ serverUrl: "https://core", accessToken: "tok1", http: slow });
    const startedAt = Date.now();

    await expect(client.listExecutors({ timeoutMs: 100 })).rejects.toBeInstanceOf(VenyaTimeoutError);

    expect(Date.now() - startedAt).toBeLessThan(350);
  });

  it("rejects a token that cannot be sent as a header, with an explanation instead of a later 'unreachable'", () => {
    for (const bad of ["", "has space", "line\nbreak", "tab\there"]) {
      expect(() => new VenyaClient({ serverUrl: "https://core", accessToken: bad })).toThrow(VenyaConfigError);
    }
  });
});

describe("assertSafeServerUrl", () => {
  it("accepts https anywhere and plain http only on loopback", () => {
    expect(() => assertSafeServerUrl("https://venya-core.lan")).not.toThrow();
    expect(() => assertSafeServerUrl("http://localhost:8000")).not.toThrow();
    expect(() => assertSafeServerUrl("http://127.0.0.1:8000")).not.toThrow();
    expect(() => assertSafeServerUrl("http://[::1]:8000")).not.toThrow();
  });

  it("refuses to send a bearer token in plaintext to a non-local host", () => {
    expect(() => assertSafeServerUrl("http://venya-core.lan")).toThrow(VenyaConfigError);
    expect(() => assertSafeServerUrl("ftp://venya-core.lan")).toThrow(VenyaConfigError);
    expect(() => assertSafeServerUrl("not a url")).toThrow(VenyaConfigError);
    expect(() => new VenyaClient({ serverUrl: "http://venya-core.lan", accessToken: "t" })).toThrow(VenyaConfigError);
  });

  it("refuses a URL that is more than a place — credentials, a query string, or a fragment", () => {
    for (const url of ["https://user:pw@core.lan", "https://user@core.lan", "https://core.lan/?x=", "https://core.lan/#frag", "http://localhost@evil.example"]) {
      expect(() => assertSafeServerUrl(url)).toThrow(VenyaConfigError);
    }
  });

  it("never repeats what was typed in its error — a pasted token in the wrong box must not reach the audit log", () => {
    const typed = "definitely-not-a-url-but-maybe-a-token";
    try {
      assertSafeServerUrl(typed);
      throw new Error("expected a VenyaConfigError");
    } catch (error) {
      expect(error).toBeInstanceOf(VenyaConfigError);
      expect((error as Error).message).not.toContain(typed);
    }
  });

  it("gives one core one spelling", () => {
    expect(canonicalServerUrl("HTTPS://Core.LAN:443/")).toBe("https://core.lan");
    expect(canonicalServerUrl("https://core.lan/venya/")).toBe("https://core.lan/venya");
    expect(new VenyaClient({ serverUrl: "https://Core.lan:443/", accessToken: "t" }).getServerUrl()).toBe("https://core.lan");
  });
});
