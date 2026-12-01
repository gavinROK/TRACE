import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "./server";
import { TraceClient } from "./trace-client";

/**
 * This is the real test that Claude can discover TRACE's tools and run
 * one — a real MCP Client (the same class Claude Code's MCP integration
 * uses) talks the actual MCP protocol to a real McpServer over a real
 * transport, in-process. Only the HTTP layer underneath TraceClient is
 * faked (global fetch), since there's no live TRACE API/Postgres in
 * this environment — see README.md "What's tested" for what remains to
 * verify against a running `npm run dev` stack.
 */
describe("TRACE MCP server (end-to-end over the real MCP protocol)", () => {
  const fetchMock = jest.fn();
  beforeEach(() => {
    fetchMock.mockReset();
    (global as unknown as { fetch: typeof fetch }).fetch = fetchMock;
  });

  async function connectedClient() {
    const traceClient = new TraceClient({ baseUrl: "http://localhost:4000", serviceToken: "test-token" });
    const server = createServer(traceClient);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test-client", version: "1.0.0" });
    await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
    return client;
  }

  it("lists all registered tools — tool discovery, matching PRODUCT_SPEC.md section 11 plus TRACE v0.4/v0.5/v0.6's additions and the read-only venya tools", async () => {
    const client = await connectedClient();

    const { tools } = await client.listTools();

    expect(tools.map((t) => t.name).sort()).toEqual(
      [
        "trace_execute_command",
        "trace_execute_group_command",
        "trace_get_capabilities",
        "trace_get_credential_enrollment_status",
        "trace_get_device",
        "trace_get_health",
        "trace_get_logs",
        "trace_get_metrics",
        "trace_get_operation_status",
        "trace_get_pending_action_status",
        "trace_get_topology",
        "trace_get_vm_inventory",
        "trace_list_alerts",
        "trace_list_devices",
        "trace_list_environments",
        "trace_list_unenrolled_devices",
        "trace_onboard_device",
        "trace_perform_action",
        "trace_diagnose_device",
        "trace_detect_local_network",
        "trace_scan_network",
        "trace_request_credential_enrollment",
        "trace_update_device",
        "trace_run_diagnostic",
        "trace_verify_device_onboarding",
        "trace_get_venya_status",
        "trace_list_venya_secrets",
      ].sort(),
    );
  });

  it("executes a harmless read-only operation (trace_list_environments) end to end", async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => [{ id: "env1", name: "Home Infrastructure", slug: "home", deviceCount: 3 }],
    });
    const client = await connectedClient();

    const result = await client.callTool({ name: "trace_list_environments", arguments: {} });

    const text = (result.content as Array<{ type: string; text: string }>)[0].text;
    expect(JSON.parse(text)).toEqual([{ id: "env1", name: "Home Infrastructure", slug: "home", deviceCount: 3 }]);
  });

  it("passes structured arguments through to the right REST call for a device-scoped tool", async () => {
    fetchMock.mockResolvedValue({ ok: true, status: 200, json: async () => ({ onlineState: "ONLINE" }) });
    const client = await connectedClient();

    await client.callTool({ name: "trace_get_health", arguments: { environmentId: "env1", deviceId: "dev1" } });

    expect(fetchMock).toHaveBeenCalledWith(
      "http://localhost:4000/infra/environments/env1/devices/dev1/check-health",
      expect.objectContaining({ method: "POST" }),
    );
  });

  it("diagnoses a device missing a management address, instead of a generic error", async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        id: "dev1",
        name: "Beelink",
        category: "PHYSICAL_SERVER",
        ipAddresses: [],
        managementProtocols: [],
        enrollmentStatus: "DISCOVERED",
        onlineState: "UNKNOWN",
        capabilities: [],
        credentials: [],
      }),
    });
    const client = await connectedClient();

    const result = await client.callTool({ name: "trace_diagnose_device", arguments: { environmentId: "env1", deviceId: "dev1" } });

    const text = (result.content as Array<{ type: string; text: string }>)[0].text;
    expect(JSON.parse(text).diagnosis).toContain("Missing: a management IP address");
  });

  it("diagnoses a venya device as reached through venya — not as missing a credential it never needs", async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        id: "dev1",
        name: "web-1",
        category: "PHYSICAL_SERVER",
        ipAddresses: ["web-1"],
        managementProtocols: ["VENYA_AGENT"],
        enrollmentStatus: "ENROLLED",
        onlineState: "UNKNOWN",
        capabilities: [{ protocol: "VENYA_AGENT", capability: "executeCommand" }],
        credentials: [],
      }),
    });
    const client = await connectedClient();

    const result = await client.callTool({ name: "trace_diagnose_device", arguments: { environmentId: "env1", deviceId: "dev1" } });

    const diagnosis = JSON.parse((result.content as Array<{ type: string; text: string }>)[0].text).diagnosis as string;
    expect(diagnosis).toContain("venya executor");
    expect(diagnosis).toContain("trace_get_venya_status");
    expect(diagnosis).not.toContain("Missing: a credential");
  });

  it("surfaces a TRACE API error as a tool error rather than crashing the server", async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 404, statusText: "Not Found", json: async () => ({ message: "Device not found" }) });
    const client = await connectedClient();

    const result = await client.callTool({ name: "trace_get_device", arguments: { environmentId: "env1", deviceId: "missing" } });

    expect(result.isError).toBe(true);
  });

  describe("TRACE v0.4 — MCP tool execution is approval-gated, matching the native assistant's security controls", () => {
    it("trace_perform_action never executes directly — it passes through the backend's pending-approval response as-is", async () => {
      fetchMock.mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ pending: true, pendingActionId: "pa1", classification: "DESTRUCTIVE", message: "Requires human approval in TRACE's dashboard." }),
      });
      const client = await connectedClient();

      const result = await client.callTool({ name: "trace_perform_action", arguments: { environmentId: "env1", deviceId: "d1", action: "stop", confirm: true } });

      const text = (result.content as Array<{ type: string; text: string }>)[0].text;
      const parsed = JSON.parse(text);
      expect(parsed.pending).toBe(true);
      expect(parsed.pendingActionId).toBe("pa1");
      // The call reached the real endpoint — it's the backend, not this
      // MCP server, that refused to execute it; confirming the request
      // actually went to the actions endpoint (not silently no-op'd).
      expect(fetchMock).toHaveBeenCalledWith("http://localhost:4000/infra/environments/env1/devices/d1/actions", expect.objectContaining({ method: "POST" }));
    });

    it("trace_execute_command never executes directly either", async () => {
      fetchMock.mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ pending: true, pendingActionId: "pa2", classification: "ADMINISTRATIVE", message: "Requires human approval." }),
      });
      const client = await connectedClient();

      const result = await client.callTool({ name: "trace_execute_command", arguments: { environmentId: "env1", deviceName: "beelink", command: "reboot" } });

      const text = (result.content as Array<{ type: string; text: string }>)[0].text;
      expect(JSON.parse(text).pending).toBe(true);
    });

    it("trace_get_pending_action_status reads status without ever approving anything", async () => {
      fetchMock.mockResolvedValue({ ok: true, status: 200, json: async () => ({ id: "pa1", status: "APPROVED", resultJson: { success: true } }) });
      const client = await connectedClient();

      const result = await client.callTool({ name: "trace_get_pending_action_status", arguments: { environmentId: "env1", pendingActionId: "pa1" } });

      expect(fetchMock).toHaveBeenCalledWith("http://localhost:4000/infra/environments/env1/ai/pending-actions/pa1", expect.anything());
      const text = (result.content as Array<{ type: string; text: string }>)[0].text;
      expect(JSON.parse(text).status).toBe("APPROVED");
    });
  });

  describe("TRACE v0.5 — temporary credential enrollment never carries a secret through this server", () => {
    it("trace_request_credential_enrollment sends only protocol/label — the arguments schema has no payload field at all", async () => {
      fetchMock.mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ pending: true, pendingActionId: "pa3", classification: "ADMINISTRATIVE", message: "Requires human approval." }),
      });
      const client = await connectedClient();

      const result = await client.callTool({
        name: "trace_request_credential_enrollment",
        arguments: { environmentId: "env1", deviceId: "d1", protocol: "SSH", label: "router-ssh" },
      });

      expect(fetchMock).toHaveBeenCalledWith(
        "http://localhost:4000/infra/environments/env1/devices/d1/credential-enrollment-sessions",
        expect.objectContaining({ method: "POST", body: JSON.stringify({ protocol: "SSH", label: "router-ssh" }) }),
      );
      const text = (result.content as Array<{ type: string; text: string }>)[0].text;
      const parsed = JSON.parse(text);
      expect(parsed.pending).toBe(true);
      expect(parsed.pendingActionId).toBe("pa3");
    });

    it("trace_get_credential_enrollment_status is read-only and reports a countdown, never a secret", async () => {
      fetchMock.mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ id: "ces1", deviceId: "d1", protocol: "SSH", status: "AUTHORIZED", secondsRemaining: 212 }),
      });
      const client = await connectedClient();

      const result = await client.callTool({
        name: "trace_get_credential_enrollment_status",
        arguments: { environmentId: "env1", deviceId: "d1" },
      });

      expect(fetchMock).toHaveBeenCalledWith(
        "http://localhost:4000/infra/environments/env1/devices/d1/credential-enrollment-sessions/active",
        expect.anything(),
      );
      const text = (result.content as Array<{ type: string; text: string }>)[0].text;
      const parsed = JSON.parse(text);
      expect(parsed.status).toBe("AUTHORIZED");
      expect(parsed.secondsRemaining).toBe(212);
      expect(text).not.toMatch(/password|secret|privateKey/i);
    });
  });

  describe("TRACE v0.6 — device onboarding is approval-gated for configuration, ungated for verification", () => {
    it("trace_onboard_device never executes immediately — it passes through the backend's pending-approval response as-is", async () => {
      fetchMock.mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ pending: true, pendingActionId: "pa4", classification: "ADMINISTRATIVE", message: "Requires human approval." }),
      });
      const client = await connectedClient();

      const result = await client.callTool({
        name: "trace_onboard_device",
        arguments: { environmentId: "env1", ip: "192.168.0.1", name: "Router", category: "ROUTER" },
      });

      expect(fetchMock).toHaveBeenCalledWith(
        "http://localhost:4000/infra/environments/env1/onboarding/configure",
        expect.objectContaining({ method: "POST", body: JSON.stringify({ ip: "192.168.0.1", name: "Router", category: "ROUTER" }) }),
      );
      const parsed = JSON.parse((result.content as Array<{ type: string; text: string }>)[0].text);
      expect(parsed.pending).toBe(true);
      expect(parsed.pendingActionId).toBe("pa4");
    });

    it("trace_verify_device_onboarding calls the verify endpoint directly — no pending-approval wrapper", async () => {
      fetchMock.mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ ready: true, onlineState: "ONLINE", enrollmentStatus: "ENROLLED", monitoringEligible: true }),
      });
      const client = await connectedClient();

      const result = await client.callTool({ name: "trace_verify_device_onboarding", arguments: { environmentId: "env1", deviceId: "d1" } });

      expect(fetchMock).toHaveBeenCalledWith(
        "http://localhost:4000/infra/environments/env1/onboarding/d1/verify",
        expect.objectContaining({ method: "POST" }),
      );
      const parsed = JSON.parse((result.content as Array<{ type: string; text: string }>)[0].text);
      expect(parsed.enrollmentStatus).toBe("ENROLLED");
      expect(parsed.monitoringEligible).toBe(true);
    });
  });

  describe("TRACE v0.4 — new read-only tools reuse existing data, no separate backend logic", () => {
    it("trace_list_unenrolled_devices filters the existing device list client-side", async () => {
      fetchMock.mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => [
          { id: "d1", name: "new-switch", enrollmentStatus: "DISCOVERED", onlineState: "UNKNOWN", lastContactAt: null, parentDevice: null },
          { id: "d2", name: "beelink", enrollmentStatus: "ENROLLED", onlineState: "ONLINE", lastContactAt: null, parentDevice: null },
        ],
      });
      const client = await connectedClient();

      const result = await client.callTool({ name: "trace_list_unenrolled_devices", arguments: { environmentId: "env1" } });

      const text = (result.content as Array<{ type: string; text: string }>)[0].text;
      const parsed = JSON.parse(text) as Array<{ id: string }>;
      expect(parsed).toHaveLength(1);
      expect(parsed[0].id).toBe("d1");
    });

    it("trace_get_vm_inventory filters by parentDevice id, matching the native assistant's own get_vm_inventory tool", async () => {
      fetchMock.mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => [
          { id: "vm1", name: "vm1", enrollmentStatus: "ENROLLED", onlineState: "ONLINE", lastContactAt: null, parentDevice: { id: "hv1", name: "beelink" } },
          { id: "vm2", name: "vm2", enrollmentStatus: "ENROLLED", onlineState: "ONLINE", lastContactAt: null, parentDevice: { id: "hv2", name: "other" } },
        ],
      });
      const client = await connectedClient();

      const result = await client.callTool({ name: "trace_get_vm_inventory", arguments: { environmentId: "env1", hypervisorDeviceId: "hv1" } });

      const parsed = JSON.parse((result.content as Array<{ type: string; text: string }>)[0].text) as Array<{ id: string }>;
      expect(parsed).toEqual([expect.objectContaining({ id: "vm1" })]);
    });

    it("trace_run_diagnostic calls the diagnostics endpoint directly — read-only, no pending-approval wrapper", async () => {
      fetchMock.mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ name: "os_info", collectedAt: "2026-01-01T00:00:00.000Z", output: "Ubuntu 22.04" }),
      });
      const client = await connectedClient();

      const result = await client.callTool({ name: "trace_run_diagnostic", arguments: { environmentId: "env1", deviceId: "d1", name: "os_info" } });

      expect(fetchMock).toHaveBeenCalledWith(
        "http://localhost:4000/infra/environments/env1/devices/d1/diagnostics",
        expect.objectContaining({ method: "POST" }),
      );
      const parsed = JSON.parse((result.content as Array<{ type: string; text: string }>)[0].text);
      expect(parsed.output).toBe("Ubuntu 22.04");
      expect(parsed.pending).toBeUndefined();
    });

    it("trace_list_alerts honestly reports no alerting engine instead of fabricating alerts", async () => {
      fetchMock.mockImplementation((url: string) =>
        Promise.resolve({
          ok: true,
          status: 200,
          json: async () =>
            url.includes("/devices")
              ? [{ id: "d1", name: "router", enrollmentStatus: "ENROLLED", onlineState: "OFFLINE", lastContactAt: null, parentDevice: null }]
              : [],
        }),
      );
      const client = await connectedClient();

      const result = await client.callTool({ name: "trace_list_alerts", arguments: { environmentId: "env1" } });

      const parsed = JSON.parse((result.content as Array<{ type: string; text: string }>)[0].text);
      expect(parsed.alertingImplemented).toBe(false);
      expect(parsed.devicesCurrentlyOffline).toEqual([{ id: "d1", name: "router", lastContactAt: null }]);
    });
  });

  describe("a connection that may only read — the default — still answers what it can, and says what it could not", () => {
    const refused = (message: string) => ({ ok: false, status: 403, statusText: "Forbidden", json: async () => ({ statusCode: 403, message }) });
    const text = (result: unknown) => (result as { content: Array<{ text: string }> }).content[0].text;

    it("answers a health question with the last state TRACE recorded, said to be exactly that, when it may not run a check", async () => {
      fetchMock.mockImplementation((_url: string, init?: { method?: string }) =>
        Promise.resolve(
          init?.method === "POST"
            ? refused("This connection may read, not look at devices.")
            : { ok: true, status: 200, json: async () => ({ id: "dev1", onlineState: "OFFLINE", lastContactAt: "2026-11-30T10:00:00Z" }) },
        ),
      );
      const client = await connectedClient();
      const result = await client.callTool({ name: "trace_get_health", arguments: { environmentId: "env1", deviceId: "dev1" } });
      expect(result.isError).not.toBe(true);
      expect(JSON.parse(text(result))).toMatchObject({ checkedNow: false, onlineState: "OFFLINE", lastContactAt: "2026-11-30T10:00:00Z", note: expect.stringContaining("not a check made now") });
    });

    it("still says what is offline when the record is not open to it, and says the record was withheld", async () => {
      fetchMock.mockImplementation((url: string) =>
        Promise.resolve(
          url.includes("/audit-log")
            ? refused("Reading the record takes the history capability.")
            : { ok: true, status: 200, json: async () => [{ id: "d1", name: "router", enrollmentStatus: "ENROLLED", onlineState: "OFFLINE", lastContactAt: null, parentDevice: null }] },
        ),
      );
      const client = await connectedClient();
      const parsed = JSON.parse(text(await client.callTool({ name: "trace_list_alerts", arguments: { environmentId: "env1" } })));
      expect(parsed.devicesCurrentlyOffline).toEqual([{ id: "d1", name: "router", lastContactAt: null }]);
      expect(parsed.recentAuditLog.withheld).toContain("history capability");
    });

    it("is told plainly when it asks to change something: TRACE's own refusal, not a generic failure", async () => {
      fetchMock.mockResolvedValue(refused("This operation is not available to an AI or MCP client. It has to be done by a person signed in to TRACE."));
      const client = await connectedClient();
      const result = await client.callTool({ name: "trace_update_device", arguments: { environmentId: "env1", deviceId: "dev1", tags: ["x"] } });
      expect(result.isError).toBe(true);
      expect(text(result)).toContain("TRACE API error (403): This operation is not available to an AI or MCP client");
    });

    it("says what kind of failure it was when TRACE cannot be reached or does not accept the token — never just 'fetch failed'", async () => {
      const client = await connectedClient();
      fetchMock.mockRejectedValue(Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } }));
      const unreachable = text(await client.callTool({ name: "trace_list_environments", arguments: {} }));
      expect(unreachable).toContain("TRACE could not be reached.");
      expect(unreachable).toContain("[network]");
      expect(unreachable).not.toMatch(/^fetch failed$/);

      fetchMock.mockResolvedValue({ ok: false, status: 401, statusText: "Unauthorized", json: async () => ({ statusCode: 401, code: "TOKEN_NOT_RECOGNIZED", message: "TRACE does not recognize this access token." }) });
      const unknown = text(await client.callTool({ name: "trace_list_environments", arguments: {} }));
      expect(unknown).toContain("TRACE API error (401): TRACE does not recognize the token this bridge presented.");
      expect(unknown).toContain("belongs to one TRACE installation");
      expect(unknown).toContain("Settings → Integrations");
      expect(unknown).not.toContain("test-token");
    });
  });

  describe("venya — read-only visibility; connecting or re-authenticating stays with a human", () => {
    it("trace_get_venya_status reads the status endpoint and passes the session state through", async () => {
      fetchMock.mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({
          state: "active",
          serverUrl: "https://venya.lab:8443",
          executors: [{ id: "web-1", hostname: "web-1", online: true, status: "active", lastHeartbeat: null, version: "0.1.0", deviceId: "d1" }],
        }),
      });
      const client = await connectedClient();

      const result = await client.callTool({ name: "trace_get_venya_status", arguments: { environmentId: "env1" } });

      const [url, init] = fetchMock.mock.calls[0];
      expect(url).toBe("http://localhost:4000/infra/environments/env1/venya/status");
      expect(init.method).toBeUndefined();
      const parsed = JSON.parse((result.content as Array<{ type: string; text: string }>)[0].text);
      expect(parsed.state).toBe("active");
      expect(parsed.executors).toEqual([expect.objectContaining({ id: "web-1", deviceId: "d1" })]);
    });

    it("trace_list_venya_secrets returns metadata from the secrets endpoint", async () => {
      fetchMock.mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ secrets: [{ id: 7, key: "web3-ssh", purpose: "ssh_login", username: "admin" }] }),
      });
      const client = await connectedClient();

      const result = await client.callTool({ name: "trace_list_venya_secrets", arguments: { environmentId: "env1" } });

      expect(fetchMock.mock.calls[0][0]).toBe("http://localhost:4000/infra/environments/env1/venya/secrets");
      const parsed = JSON.parse((result.content as Array<{ type: string; text: string }>)[0].text);
      expect(parsed.secrets).toEqual([{ id: 7, key: "web3-ssh", purpose: "ssh_login", username: "admin" }]);
    });

    it("reports an expired venya session as a tool error carrying TRACE's own explanation", async () => {
      fetchMock.mockResolvedValue({
        ok: false,
        status: 409,
        statusText: "Conflict",
        json: async () => ({ statusCode: 409, code: "VENYA_SESSION_EXPIRED", message: "The venya session has expired — re-authenticate with `venya login`." }),
      });
      const client = await connectedClient();

      const result = await client.callTool({ name: "trace_list_venya_secrets", arguments: { environmentId: "env1" } });

      expect(result.isError).toBe(true);
      expect((result.content as Array<{ type: string; text: string }>)[0].text).toContain("re-authenticate");
    });

    it("offers no tool that could connect, sync, or disconnect venya", async () => {
      const client = await connectedClient();

      const { tools } = await client.listTools();

      expect(tools.map((t) => t.name).filter((name) => name.includes("venya")).sort()).toEqual(["trace_get_venya_status", "trace_list_venya_secrets"]);
    });
  });
});
