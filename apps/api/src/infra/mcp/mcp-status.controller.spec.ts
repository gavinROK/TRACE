import { ForbiddenException } from "@nestjs/common";
import { CONNECT_COMMANDS, isSafeForCommand } from "./connect-commands";
import { McpStatusController } from "./mcp-status.controller";

const req = (actor: string) => ({ actor, principal: { kind: "user", actor, userId: "u1" } }) as never;
const MANIFEST = { version: "0.11.0", sha256: "ab".repeat(32), bytes: 800_000, minimumNode: 18 };

function controllerWith(manifest: typeof MANIFEST | null = MANIFEST) {
  const connections = { handshake: jest.fn(async () => ({ identity: { kind: "user" } })) };
  return { controller: new McpStatusController({ manifest: () => manifest } as never, connections as never), connections };
}

describe("McpStatusController", () => {
  const originalEnv = { ...process.env };
  afterEach(() => {
    process.env = { ...originalEnv };
  });

  it("says where the outside world reaches the API when the deployment states it — never a guess", () => {
    process.env.TRACE_PUBLIC_API_URL = "https://trace.home.arpa:8443/trace-api/";
    expect(controllerWith().controller.getStatus(req("user:u1")).publicApiUrl).toBe("https://trace.home.arpa:8443/trace-api");
    delete process.env.TRACE_PUBLIC_API_URL;
    // Not stated: null. The interface then uses the address it is itself using; nothing here invents "localhost:4000".
    expect(controllerWith().controller.getStatus(req("user:u1")).publicApiUrl).toBeNull();
  });

  it("says whether the installation signs its certificate with an authority of its own — or that the deployment does not say", () => {
    process.env.TRACE_TLS_MODE = "internal";
    expect(controllerWith().controller.getStatus(req("user:u1")).ownAuthority).toBe(true);
    process.env.TRACE_TLS_MODE = "/certs/fullchain.pem /certs/privkey.pem";
    expect(controllerWith().controller.getStatus(req("user:u1")).ownAuthority).toBe(false);
    delete process.env.TRACE_TLS_MODE;
    expect(controllerWith().controller.getStatus(req("user:u1")).ownAuthority).toBeNull();
  });

  it("reports the bridge this server hands out, and says so when none has been built", () => {
    expect(controllerWith().controller.getStatus(req("user:u1")).bridge).toMatchObject({ version: "0.11.0", minimumSupported: "0.11.0" });
    expect(controllerWith(null).controller.getStatus(req("user:u1")).bridge).toBeNull();
  });

  it("says whether a shared token is in use without ever returning it — and that it is not, when it is switched off", () => {
    process.env.TRACE_MCP_SERVICE_TOKEN = "super-secret-token-value";
    process.env.TRACE_MCP_READ_ONLY = "true";
    const status = controllerWith().controller.getStatus(req("user:u1"));
    expect(status).toMatchObject({ serviceTokenConfigured: true, readOnly: true });
    expect(JSON.stringify(status)).not.toContain("super-secret-token-value");

    process.env.TRACE_MCP_SHARED_TOKEN = "off";
    expect(controllerWith().controller.getStatus(req("user:u1")).serviceTokenConfigured).toBe(false);
  });

  it("refuses a program — this is for the Settings page", () => {
    expect(() => controllerWith().controller.getStatus(req("claude-mcp"))).toThrow(ForbiddenException);
    expect(() => controllerWith().controller.getStatus(req("client:c1"))).toThrow(ForbiddenException);
  });

  it("passes a handshake the caller's own identity and the version its bridge reported", async () => {
    const { controller, connections } = controllerWith();
    const request = req("client:c1");
    await controller.handshake(request, "0.11.0");
    expect(connections.handshake).toHaveBeenCalledWith((request as { principal: unknown }).principal, "0.11.0");
  });
});

describe("the connect commands", () => {
  const all = Object.values(CONNECT_COMMANDS);

  it("never turn certificate verification off", () => {
    for (const command of all) expect(command).not.toMatch(/(^|\s)(-k|--insecure)(\s|$)|NODE_TLS_REJECT_UNAUTHORIZED|-[a-zA-Z]*k[a-zA-Z]* /);
  });

  it("verify every connection against the installation's own authority when it has one", () => {
    expect(CONNECT_COMMANDS.localCa).toContain('--cacert "$d/ca.crt"');
    expect(CONNECT_COMMANDS.localCa.match(/--cacert/g)).toHaveLength(2); // the download, and what the installer is told to use
  });

  it("download the installer to a file and run that, rather than piping a download into a shell", () => {
    for (const command of all) {
      expect(command).not.toMatch(/\|\s*sh\b/);
      expect(command).toContain('-o "$d/install.sh"');
    }
  });

  it("carry no address of their own — only the placeholders the caller fills", () => {
    for (const command of all) {
      expect(command).not.toMatch(/localhost|4000|https?:\/\//);
      expect(command).toContain("{URL}");
      expect(command).toContain("{CODE}");
    }
  });

  it("refuse a value that could break out of its quotes", () => {
    expect(isSafeForCommand("https://trace.home.arpa:8443/trace-api")).toBe(true);
    expect(isSafeForCommand("-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----")).toBe(true);
    expect(isSafeForCommand("https://x/'; rm -rf ~; '")).toBe(false);
    expect(isSafeForCommand("a\\b")).toBe(false);
  });
});
