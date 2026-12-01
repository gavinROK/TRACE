import { TraceClient, TraceClientError } from "./trace-client";

describe("TraceClient", () => {
  const fetchMock = jest.fn();
  beforeEach(() => {
    fetchMock.mockReset();
    (global as unknown as { fetch: typeof fetch }).fetch = fetchMock;
  });

  const client = new TraceClient({ baseUrl: "http://localhost:4000", serviceToken: "secret-token" });

  it("sends the service token as a Bearer header on every request", async () => {
    fetchMock.mockResolvedValue({ ok: true, status: 200, json: async () => [] });

    await client.listEnvironments();

    expect(fetchMock).toHaveBeenCalledWith(
      "http://localhost:4000/infra/environments",
      expect.objectContaining({ headers: expect.objectContaining({ Authorization: "Bearer secret-token" }) }),
    );
  });

  it("throws TraceClientError with the API's message on a non-2xx response", async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 404, statusText: "Not Found", json: async () => ({ message: "Device not found" }) });

    await expect(client.getDevice("env1", "missing")).rejects.toThrow(TraceClientError);
    await expect(client.getDevice("env1", "missing")).rejects.toThrow("Device not found");
  });

  it("builds the exec-group request body with confirm and timeout", async () => {
    fetchMock.mockResolvedValue({ ok: true, status: 200, json: async () => [] });

    await client.executeGroupCommand("env1", ["a", "b"], "uptime", 5000, true);

    const [, init] = fetchMock.mock.calls[0];
    expect(JSON.parse(init.body)).toEqual({ deviceNames: ["a", "b"], command: "uptime", timeoutMs: 5000, confirm: true });
  });

  it("checks a pending action's status via a GET to the shared pending-actions endpoint", async () => {
    fetchMock.mockResolvedValue({ ok: true, status: 200, json: async () => ({ status: "APPROVED" }) });

    await client.getPendingActionStatus("env1", "pa1");

    expect(fetchMock).toHaveBeenCalledWith(
      "http://localhost:4000/infra/environments/env1/ai/pending-actions/pa1",
      expect.objectContaining({ headers: expect.objectContaining({ Authorization: "Bearer secret-token" }) }),
    );
  });

  it("requestCredentialEnrollment posts only protocol/label — never a secret field", async () => {
    fetchMock.mockResolvedValue({ ok: true, status: 200, json: async () => ({ pending: true, pendingActionId: "pa1" }) });

    await client.requestCredentialEnrollment("env1", "d1", "SSH", "router-ssh");

    expect(fetchMock).toHaveBeenCalledWith(
      "http://localhost:4000/infra/environments/env1/devices/d1/credential-enrollment-sessions",
      expect.objectContaining({ method: "POST", body: JSON.stringify({ protocol: "SSH", label: "router-ssh" }) }),
    );
  });

  it("getCredentialEnrollmentStatus reads the active-session endpoint — no body, no secret", async () => {
    fetchMock.mockResolvedValue({ ok: true, status: 200, json: async () => ({ status: "AUTHORIZED", secondsRemaining: 240 }) });

    const result = await client.getCredentialEnrollmentStatus("env1", "d1");

    expect(fetchMock).toHaveBeenCalledWith(
      "http://localhost:4000/infra/environments/env1/devices/d1/credential-enrollment-sessions/active",
      expect.objectContaining({ headers: expect.objectContaining({ Authorization: "Bearer secret-token" }) }),
    );
    expect(result).toEqual({ status: "AUTHORIZED", secondsRemaining: 240 });
  });

  it("onboardDevice posts ip/name/category to the configure endpoint", async () => {
    fetchMock.mockResolvedValue({ ok: true, status: 200, json: async () => ({ pending: true, pendingActionId: "pa1" }) });

    await client.onboardDevice("env1", "192.168.0.1", "Router", "ROUTER");

    expect(fetchMock).toHaveBeenCalledWith(
      "http://localhost:4000/infra/environments/env1/onboarding/configure",
      expect.objectContaining({ method: "POST", body: JSON.stringify({ ip: "192.168.0.1", name: "Router", category: "ROUTER" }) }),
    );
  });

  it("verifyDeviceOnboarding posts to the per-device verify endpoint with no body", async () => {
    fetchMock.mockResolvedValue({ ok: true, status: 200, json: async () => ({ ready: true, onlineState: "ONLINE" }) });

    await client.verifyDeviceOnboarding("env1", "d1");

    expect(fetchMock).toHaveBeenCalledWith(
      "http://localhost:4000/infra/environments/env1/onboarding/d1/verify",
      expect.objectContaining({ method: "POST" }),
    );
  });

  it("getVenyaStatus and listVenyaSecrets are plain GETs — nothing is sent to venya-mutating routes", async () => {
    fetchMock.mockResolvedValue({ ok: true, status: 200, json: async () => ({ state: "active" }) });

    await client.getVenyaStatus("env1");
    await client.listVenyaSecrets("env1");

    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      "http://localhost:4000/infra/environments/env1/venya/status",
      "http://localhost:4000/infra/environments/env1/venya/secrets",
    ]);
    for (const [, init] of fetchMock.mock.calls) {
      expect(init.method).toBeUndefined();
      expect(init.body).toBeUndefined();
    }
  });

  it("exposes no way to connect, sync, or disconnect venya", () => {
    const methods = Object.getOwnPropertyNames(TraceClient.prototype).filter((name) => /venya/i.test(name));

    expect(methods.sort()).toEqual(["getVenyaStatus", "listVenyaSecrets"]);
  });

  it("encodes every id it puts in a URL path, so a crafted id can never steer the request to a different route", async () => {
    fetchMock.mockResolvedValue({ ok: true, status: 200, json: async () => ({}) });
    const hostile = "x/../../console/runs/run1/cancel#";

    await client.checkHealth("env1", hostile);
    await client.getDevice("../../auth/logout?", "d1");
    await client.getPendingActionStatus("env1", "../../../venya/session");

    const urls = fetchMock.mock.calls.map(([url]) => String(url));
    for (const url of urls) {
      // The path a server would route on, after it resolves dot segments.
      expect(new URL(url).pathname).not.toMatch(/\/cancel$|\/logout|\/venya\/session$/);
      // No path segment is a dot segment: the hostile text stays inside one encoded segment.
      expect(new URL(url).pathname.split("/")).not.toEqual(expect.arrayContaining([".."]));
    }
    expect(urls[0]).toBe(`http://localhost:4000/infra/environments/env1/devices/${encodeURIComponent(hostile)}/check-health`);
  });
});
