import { ValidationPipe, type INestApplication } from "@nestjs/common";
import { APP_FILTER } from "@nestjs/core";
import { Test } from "@nestjs/testing";
import type { AddressInfo } from "node:net";
import { TraceAccessGuard } from "../auth/trace-access.guard";
import { TraceAuthService } from "../auth/trace-auth.service";
import { VenyaSessionExpiredError, VenyaUnreachableError } from "../connectors/venya/venya-client";
import { VenyaExceptionFilter } from "../connectors/venya/venya-exception.filter";
import { VenyaLocalSessionError } from "./venya-local-session";
import { VenyaController } from "./venya.controller";
import { VenyaService } from "./venya.service";
import { PrismaService } from "../../prisma/prisma.service";
import { AuthorizationService } from "../authz/authorization.service";
import { buildAccessWorld } from "../authz/authz.testing";

/**
 * The venya routes over real HTTP, through the real guard and the same
 * validation pipe main.ts installs — because what this integration
 * promises is partly a matter of status codes: an AI/MCP caller is
 * refused the mutating routes, an expired venya session is never a 401,
 * and a request can't smuggle in an unknown setting.
 */
describe("venya routes over HTTP", () => {
  const MCP_TOKEN = "test-mcp-service-token";
  const venya = { status: jest.fn(), listSecrets: jest.fn(), connect: jest.fn(), sync: jest.fn(), disconnect: jest.fn() };
  const authService = { validateSessionToken: jest.fn() };

  const world = buildAccessWorld();
  world.organization("home");
  world.environment("home", "env1");
  world.member("home", "u1", "OWNER");

  let app: INestApplication;
  let base: string;
  const saved = { token: process.env.TRACE_MCP_SERVICE_TOKEN, readOnly: process.env.TRACE_MCP_READ_ONLY };

  beforeAll(async () => {
    process.env.TRACE_MCP_SERVICE_TOKEN = MCP_TOKEN;
    delete process.env.TRACE_MCP_READ_ONLY;

    const moduleRef = await Test.createTestingModule({
      controllers: [VenyaController],
      providers: [
        TraceAccessGuard,
        { provide: TraceAuthService, useValue: authService },
        // The real authorization service, over one organization whose owner is the signed-in person.
        { provide: AuthorizationService, useValue: world.authz },
        { provide: PrismaService, useValue: world.prisma },
        { provide: VenyaService, useValue: venya },
        // The same app-wide filter ConnectorsModule registers.
        { provide: APP_FILTER, useClass: VenyaExceptionFilter },
      ],
    }).compile();
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.listen(0, "127.0.0.1");
    base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}/infra/environments/env1/venya`;
  });

  afterAll(async () => {
    await app.close();
    if (saved.token === undefined) delete process.env.TRACE_MCP_SERVICE_TOKEN;
    else process.env.TRACE_MCP_SERVICE_TOKEN = saved.token;
    if (saved.readOnly !== undefined) process.env.TRACE_MCP_READ_ONLY = saved.readOnly;
  });

  beforeEach(() => {
    // Only this file's own stand-ins: the access world's are what answers "who may do this here".
    for (const mock of [...Object.values(venya), authService.validateSessionToken]) mock.mockReset();
    authService.validateSessionToken.mockImplementation((token: string) => Promise.resolve(token === "good-session" ? { id: "u1" } : null));
  });

  const human = { Cookie: "trace_session=good-session" };
  const mcp = { Authorization: `Bearer ${MCP_TOKEN}` };
  const call = (method: string, path: string, headers: Record<string, string> = {}, body?: unknown) =>
    fetch(`${base}${path}`, {
      method,
      headers: { ...(body === undefined ? {} : { "Content-Type": "application/json" }), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });

  const ROUTES: Array<[string, string, unknown?]> = [
    ["GET", "/status"],
    ["GET", "/secrets"],
    ["POST", "/connect", { useLocalCliSession: true }],
    ["POST", "/sync"],
    ["DELETE", "/session"],
  ];

  it("rejects every route without a TRACE login", async () => {
    for (const [method, path, body] of ROUTES) {
      expect([method, path, (await call(method, path, {}, body)).status]).toEqual([method, path, 401]);
      expect([method, path, (await call(method, path, { Cookie: "trace_session=forged" }, body)).status]).toEqual([method, path, 401]);
    }
    for (const mock of Object.values(venya)) expect(mock).not.toHaveBeenCalled();
  });

  it("lets an MCP client read status and secret names, and refuses it every mutating route", async () => {
    venya.status.mockResolvedValue({ state: "active", serverUrl: "https://core", executors: [] });
    venya.listSecrets.mockResolvedValue([{ id: 7, key: "web3-ssh" }]);

    const status = await call("GET", "/status", mcp);
    expect(status.status).toBe(200);
    expect(await status.json()).toEqual({ state: "active", serverUrl: "https://core", executors: [] });
    const secrets = await call("GET", "/secrets", mcp);
    expect(await secrets.json()).toEqual({ secrets: [{ id: 7, key: "web3-ssh" }] });

    expect((await call("POST", "/connect", mcp, { useLocalCliSession: true })).status).toBe(403);
    expect((await call("POST", "/connect", mcp, { serverUrl: "https://core", accessToken: "tok" })).status).toBe(403);
    expect((await call("POST", "/sync", mcp)).status).toBe(403);
    expect((await call("DELETE", "/session", mcp)).status).toBe(403);
    expect(venya.connect).not.toHaveBeenCalled();
    expect(venya.sync).not.toHaveBeenCalled();
    expect(venya.disconnect).not.toHaveBeenCalled();
  });

  it("lets a signed-in person connect, sync, and disconnect, attributed to them", async () => {
    venya.connect.mockResolvedValue({ state: "active", serverUrl: "https://core", inventory: { discovered: 0 } });
    venya.sync.mockResolvedValue({ discovered: 0 });
    venya.disconnect.mockResolvedValue({ disconnected: true });

    const connect = await call("POST", "/connect", human, { useLocalCliSession: true });
    expect(connect.ok).toBe(true);
    expect(venya.connect).toHaveBeenCalledWith("env1", "user:u1", { source: "local-cli", caCertPath: undefined });

    expect((await call("POST", "/sync", human)).ok).toBe(true);
    expect(venya.sync).toHaveBeenCalledWith("env1", "user:u1");
    expect((await call("DELETE", "/session", human)).ok).toBe(true);
    expect(venya.disconnect).toHaveBeenCalledWith("env1", "user:u1");
  });

  it("rejects a connect request with an unknown setting, a wrong type, or neither way of connecting", async () => {
    expect((await call("POST", "/connect", human, { useLocalCliSession: true, skipTlsVerification: true })).status).toBe(400);
    expect((await call("POST", "/connect", human, { useLocalCliSession: "yes" })).status).toBe(400);
    expect((await call("POST", "/connect", human, { serverUrl: "https://core", accessToken: 12345 })).status).toBe(400);
    expect((await call("POST", "/connect", human, { serverUrl: "https://core" })).status).toBe(400);
    expect((await call("POST", "/connect", human, {})).status).toBe(400);
    expect(venya.connect).not.toHaveBeenCalled();
  });

  it("answers an expired venya session with 409 + VENYA_SESSION_EXPIRED — never 401, which would read as a dead TRACE login", async () => {
    venya.sync.mockRejectedValue(new VenyaSessionExpiredError());
    venya.listSecrets.mockRejectedValue(new VenyaSessionExpiredError());

    for (const response of [await call("POST", "/sync", human), await call("GET", "/secrets", human)]) {
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ statusCode: 409, code: "VENYA_SESSION_EXPIRED", message: expect.stringContaining("venya login") });
    }
  });

  it("answers an unreachable venya core with 502", async () => {
    venya.connect.mockRejectedValue(new VenyaUnreachableError("connect ECONNREFUSED 10.0.0.9:8443"));

    const response = await call("POST", "/connect", human, { serverUrl: "https://10.0.0.9:8443", accessToken: "tok-SECRET-9f3a" });

    expect(response.status).toBe(502);
    expect(JSON.stringify(await response.json())).not.toContain("tok-SECRET-9f3a");
  });

  it("answers a missing local CLI session, or an unusable connection setting, with 400", async () => {
    venya.connect.mockRejectedValue(new VenyaLocalSessionError("No venya CLI session was found"));

    const response = await call("POST", "/connect", human, { useLocalCliSession: true });

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ message: "No venya CLI session was found" });
  });

  it("honours TRACE_MCP_READ_ONLY for the MCP token without affecting reads", async () => {
    process.env.TRACE_MCP_READ_ONLY = "true";
    try {
      venya.status.mockResolvedValue({ state: "not_connected" });
      expect((await call("GET", "/status", mcp)).status).toBe(200);
      expect((await call("POST", "/sync", mcp)).status).toBe(403);
    } finally {
      delete process.env.TRACE_MCP_READ_ONLY;
    }
  });
});
