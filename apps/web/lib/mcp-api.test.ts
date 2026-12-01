import { afterEach, describe, expect, it, vi } from "vitest";
import { fakeApi, text } from "@/test/api";
import { apiAddressInUse, buildConnectCommand, isSafeForCommand } from "./mcp-api";

// The templates the server holds (apps/api/src/infra/mcp/connect-commands.ts), as the status route returns them.
const commands = {
  publicTls: `sh -c 'set -e; d=$(mktemp -d); curl -fsS -o "$d/install.sh" "$1/infra/mcp/install.sh"; sh "$d/install.sh" --url "$1" --code "$2" --client "$3"' trace '{URL}' '{CODE}' '{CLIENT}'`,
  localCa: `sh -c 'set -e; d=$(mktemp -d); printf "%s\\n" "$1" > "$d/ca.crt"; curl -fsS --cacert "$d/ca.crt" -o "$d/install.sh" "$2/infra/mcp/install.sh"; sh "$d/install.sh" --url "$2" --cacert "$d/ca.crt" --code "$3" --client "$4"' trace '{CA}' '{URL}' '{CODE}' '{CLIENT}'`,
};
const CA = "-----BEGIN CERTIFICATE-----\nMIIBozCCAUmgAwIBAgIQ\nAbCd+/==\n-----END CERTIFICATE-----";
const CODE = "tsc_" + "c".repeat(43);

describe("the command that connects a client", () => {
  it("is built from this installation's own address and setup code — nothing is assumed", () => {
    const command = buildConnectCommand({ commands }, { apiUrl: "https://trace.home.arpa:8443/trace-api", setupCode: CODE, clientType: "claude-desktop", caPem: null });
    expect(command).toContain(`trace 'https://trace.home.arpa:8443/trace-api' '${CODE}' 'claude-desktop'`);
    expect(command).not.toMatch(/localhost|:4000|\{[A-Z]+\}/);
  });

  it("carries the installation's own certificate authority when it has one, so every connection is verified against it", () => {
    const command = buildConnectCommand({ commands }, { apiUrl: "https://localhost:8443/trace-api", setupCode: CODE, clientType: "claude-code", caPem: CA });
    expect(command).toContain(`trace '${CA}' 'https://localhost:8443/trace-api' '${CODE}' 'claude-code'`);
    expect(command).toContain('--cacert "$d/ca.crt"');
    expect(command).not.toMatch(/(^|\s)(-k|--insecure)(\s|$)/);
  });

  it("asks the installer to change no client's configuration for a client it does not know", () => {
    expect(buildConnectCommand({ commands }, { apiUrl: "https://t.example/trace-api", setupCode: CODE, clientType: "other", caPem: null })).toContain("'none'");
  });

  it("is not produced at all when a value could break out of its quotes", () => {
    for (const apiUrl of ["https://trace.example/x'; rm -rf ~; '", "https://trace.example/a b", "javascript:alert(1)", "https://trace.example/$(id)"]) {
      expect(buildConnectCommand({ commands }, { apiUrl, setupCode: CODE, clientType: "claude-desktop", caPem: null })).toBeNull();
    }
    expect(buildConnectCommand({ commands }, { apiUrl: "https://t.example/trace-api", setupCode: "x' y", clientType: "claude-desktop", caPem: null })).toBeNull();
    expect(isSafeForCommand(CA)).toBe(true);
  });
});

describe("the address this page reaches the API at", () => {
  afterEach(() => {
    vi.resetModules();
  });

  it("is the full address of a relative one — the page's own origin, behind the front end", async () => {
    vi.stubEnv("NEXT_PUBLIC_TRACE_API_BASE_URL", "/trace-api");
    vi.resetModules();
    const api = await import("./mcp-api");
    expect(api.apiAddressInUse("https://trace.home.arpa:8443")).toBe("https://trace.home.arpa:8443/trace-api");
    expect(api.apiIsSameOrigin()).toBe(true);
  });

  it("is an absolute one as it stands — a development machine", () => {
    expect(apiAddressInUse("http://localhost:3000")).toBe("http://localhost:4000");
  });

  it("finds the installation's certificate authority at the front end, and takes only something that is a certificate", async () => {
    vi.stubEnv("NEXT_PUBLIC_TRACE_API_BASE_URL", "/trace-api");
    vi.resetModules();
    const api = await import("./mcp-api");
    const fake = fakeApi({ "GET /trace-ca.crt": text(200, `${CA}\n`) });
    await expect(api.mcpApi.certificateAuthority()).resolves.toBe(CA);
    // A page, an error, or anything else that is not a certificate: there is no authority to carry.
    fake.on("GET /trace-ca.crt", text(200, "<!doctype html><title>TRACE</title>"));
    await expect(api.mcpApi.certificateAuthority()).resolves.toBeNull();
    fake.on("GET /trace-ca.crt", text(404, "not found"));
    await expect(api.mcpApi.certificateAuthority()).resolves.toBeNull();
  });
});
