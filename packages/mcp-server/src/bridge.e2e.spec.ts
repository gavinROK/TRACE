import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import * as https from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run } from "./cli";

/**
 * The bridge against a real HTTPS server whose certificate is signed by
 * an authority made for this test — the same situation as a TRACE
 * installation with its own certificate authority. Nothing here is
 * mocked below the HTTP handlers: real sockets, real TLS, real
 * certificate verification, real files.
 *
 * Needs the `openssl` command to make the authority; skipped where
 * there is none.
 */
const openssl = spawnSync("openssl", ["version"], { env: process.env });
const describeWithTls = openssl.status === 0 ? describe : describe.skip;

const TOKEN = "trace_" + "T".repeat(43);

function makeAuthority(dir: string) {
  const sh = (args: string[]) => {
    const result = spawnSync("openssl", args, { cwd: dir, env: process.env, encoding: "utf8" });
    if (result.status !== 0) throw new Error(`openssl ${args[0]} failed: ${result.stderr}`);
  };
  writeFileSync(join(dir, "ca.cnf"), "[req]\ndistinguished_name=dn\nx509_extensions=v3\nprompt=no\n[dn]\nCN=Test TRACE authority\n[v3]\nbasicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign,cRLSign\n");
  writeFileSync(join(dir, "leaf.cnf"), "[req]\ndistinguished_name=dn\nprompt=no\n[dn]\nCN=localhost\n");
  writeFileSync(join(dir, "leaf.ext"), "subjectAltName=DNS:localhost\nbasicConstraints=CA:FALSE\n");
  sh(["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", "ca.key", "-out", "ca.crt", "-days", "2", "-config", "ca.cnf"]);
  sh(["req", "-newkey", "rsa:2048", "-nodes", "-keyout", "leaf.key", "-out", "leaf.csr", "-config", "leaf.cnf"]);
  sh(["x509", "-req", "-in", "leaf.csr", "-CA", "ca.crt", "-CAkey", "ca.key", "-CAcreateserial", "-out", "leaf.crt", "-days", "2", "-extfile", "leaf.ext"]);
  return { ca: join(dir, "ca.crt"), key: readFileSync(join(dir, "leaf.key")), cert: readFileSync(join(dir, "leaf.crt")) };
}

describeWithTls("the bridge, over real TLS to an installation with its own certificate authority", () => {
  let server: https.Server;
  let api: string;
  let origin: string;
  let caFile: string;
  let home: string;
  let lines: string[];
  /** What the stand-in server should say; a test changes it to play a revoked token, an old server, and so on. */
  const behaviour = { codeUsed: false, tokenState: "ok" as "ok" | "revoked", hasHandshake: true, seen: [] as string[] };

  const io = { out: (line: string) => lines.push(line), err: (line: string) => lines.push(line) };
  const output = () => lines.join("\n");
  // A home directory made for the test: nothing here may ever touch the real one, where a real client's configuration lives.
  // An environment of its own: nothing of whoever (or whatever CI runner) runs this — a setup code, a
  // connection, XDG_CONFIG_HOME — reaches the bridge, and the bridge reaches none of their configuration.
  const runtime = () => ({ scriptPath: join(home, "downloaded", "trace-mcp.cjs"), execPath: "/usr/local/bin/node", home, env: {} as NodeJS.ProcessEnv });
  const configPath = () => (process.platform === "darwin" ? join(home, "Library", "Application Support", "Claude", "claude_desktop_config.json") : join(home, ".config", "Claude", "claude_desktop_config.json"));
  const connectionDir = (id = "c1") => join(home, ".trace", "mcp", new URL(api).host.replace(":", "-"), id);

  beforeAll(async () => {
    const authority = makeAuthority(mkdtempSync(join(tmpdir(), "trace-ca-")));
    caFile = authority.ca;
    server = https.createServer({ key: authority.key, cert: authority.cert }, (request, response) => {
      const json = (status: number, body: unknown) => response.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(body));
      const bearer = /^Bearer (.+)$/.exec(request.headers.authorization ?? "")?.[1];
      behaviour.seen.push(`${request.method} ${request.url}`);
      const authenticated = () => {
        if (!bearer) return json(401, { statusCode: 401, code: "AUTH_REQUIRED", message: "Not authenticated" }), false;
        if (bearer !== TOKEN) return json(401, { statusCode: 401, code: "TOKEN_NOT_RECOGNIZED", message: "TRACE does not recognize this access token." }), false;
        if (behaviour.tokenState === "revoked") return json(401, { statusCode: 401, code: "TOKEN_REVOKED", message: "This access was revoked in TRACE." }), false;
        return true;
      };
      if (request.url === "/trace-api/infra/mcp/bridge.json") {
        // A TRACE from before connections has no such route — and says so the way its API says anything: in JSON.
        return behaviour.hasHandshake ? json(200, { version: "0.11.0", sha256: "ab".repeat(32) }) : json(404, { statusCode: 404, message: "Cannot GET /infra/mcp/bridge.json" });
      }
      if (request.url === "/trace-api/infra/mcp/enroll" && request.method === "POST") {
        let raw = "";
        request.on("data", (chunk: Buffer) => (raw += chunk.toString()));
        request.on("end", () => {
          const body = JSON.parse(raw) as { code: string };
          if (body.code !== "tsc_good-code-for-this-test" || behaviour.codeUsed) return json(410, { statusCode: 410, message: "This setup code is not valid." });
          behaviour.codeUsed = true;
          json(200, { token: TOKEN, connection: { id: "c1", name: "Laptop", organization: "Home", environments: [{ id: "e1", name: "Demo Lab" }], capabilities: ["read"], expiresAt: "2027-02-28T00:00:00.000Z" }, server: { version: "0.11.0" }, bridge: { compatible: true } });
        });
        return;
      }
      if (request.url === "/trace-api/infra/mcp/handshake") {
        if (!behaviour.hasHandshake) return json(404, { statusCode: 404, message: "Cannot GET /infra/mcp/handshake" });
        if (!authenticated()) return;
        return json(200, { identity: { kind: "client", name: "Laptop", organization: "Home" }, scope: { environments: [{ id: "e1", name: "Demo Lab" }], capabilities: ["read"], expiresAt: "2027-02-28T00:00:00.000Z" }, server: { version: "0.11.0" }, bridge: { compatible: true } });
      }
      if (request.url === "/trace-api/infra/environments") {
        if (!authenticated()) return;
        return json(200, [{ id: "e1", name: "Demo Lab" }]);
      }
      // Everything else is "the interface", as behind the real front end: a page, not the API.
      response.writeHead(404, { "Content-Type": "text/html" }).end("<!doctype html><title>404</title>");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    origin = `https://localhost:${(server.address() as AddressInfo).port}`;
    api = `${origin}/trace-api`;
  });

  afterAll(async () => {
    await new Promise((resolve) => server.close(resolve));
  });

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "trace-home-"));
    mkdirSync(join(home, "downloaded"));
    writeFileSync(join(home, "downloaded", "trace-mcp.cjs"), "// the bridge, as downloaded\n");
    lines = [];
    Object.assign(behaviour, { codeUsed: false, tokenState: "ok", hasHandshake: true, seen: [] });
  });

  const connect = (extra: string[] = []) => run(["connect", "--url", api, "--code", "tsc_good-code-for-this-test", "--cacert", caFile, "--client", "claude-desktop", ...extra], io, runtime());

  it("connects: verifies the server against its own authority, keeps the token to itself, and adds one entry to Claude Desktop without disturbing the rest", async () => {
    mkdirSync(join(configPath(), ".."), { recursive: true });
    const before = { mcpServers: { filesystem: { command: "npx", args: ["-y", "some-server"] } }, theme: "dark" };
    writeFileSync(configPath(), JSON.stringify(before, null, 2));

    expect(await connect()).toBe(0);

    const dir = connectionDir();
    expect(statSync(join(dir, "token")).mode & 0o777).toBe(0o600);
    expect(readFileSync(join(dir, "token"), "utf8").trim()).toBe(TOKEN);
    expect(readFileSync(join(dir, "ca.crt"), "utf8")).toBe(readFileSync(caFile, "utf8"));
    expect(JSON.parse(readFileSync(join(dir, "connection.json"), "utf8"))).toMatchObject({ apiUrl: api, caFile: "ca.crt", name: "Laptop" });
    // The bridge the client will run is the one beside the connection, not the download.
    expect(readFileSync(join(dir, "trace-mcp.cjs"), "utf8")).toBe("// the bridge, as downloaded\n");

    const after = JSON.parse(readFileSync(configPath(), "utf8"));
    expect(after.theme).toBe("dark");
    expect(after.mcpServers.filesystem).toEqual(before.mcpServers.filesystem);
    expect(after.mcpServers.trace).toEqual({ command: "/usr/local/bin/node", args: [join(dir, "trace-mcp.cjs"), "serve", "--dir", dir] });
    const backups = readdirSync(join(configPath(), "..")).filter((name) => name.includes(".backup-"));
    expect(backups).toHaveLength(1);
    expect(JSON.parse(readFileSync(join(configPath(), "..", backups[0]), "utf8"))).toEqual(before);

    // Nothing it printed, and nothing it wrote outside the token file, contains the token.
    expect(output()).toContain('Connected to TRACE 0.11.0 at localhost');
    expect(output()).toContain("ok    Read: it can see 1 environment");
    expect(output()).not.toContain(TOKEN);
    expect(readFileSync(configPath(), "utf8")).not.toContain(TOKEN);
    expect(readFileSync(join(dir, "connection.json"), "utf8")).not.toContain(TOKEN);
  });

  it("run from the copy kept in a connection's directory, check finds that connection without being told", async () => {
    await connect();
    lines = [];
    expect(await run(["check"], io, { ...runtime(), scriptPath: join(connectionDir(), "trace-mcp.cjs") })).toBe(0);
    expect(output()).toContain("This connection works.");
    // From anywhere else, with nothing said, it explains how to connect instead of guessing.
    lines = [];
    expect(await run(["check"], io, runtime())).toBe(1);
    expect(output()).toContain("has not been connected");
  });

  it("checks an existing connection, and its machine-readable answer has no token in it", async () => {
    await connect();
    lines = [];
    expect(await run(["check", "--dir", connectionDir(), "--json"], io, runtime())).toBe(0);
    const answer = JSON.parse(output()) as { ok: boolean; steps: { name: string; ok: boolean }[]; identity: { name: string } };
    expect(answer).toMatchObject({ ok: true, identity: { name: "Laptop" } });
    expect(answer.steps.map((step) => step.name)).toEqual(["Reach TRACE", "Sign in", "Versions", "Read"]);
    expect(output()).not.toContain(TOKEN);
  });

  it("keeps with the connection the authorities this terminal's Node was told to trust, so that it works where the client starts it", async () => {
    // No --cacert: only the variable a terminal might have, and a desktop application starting the bridge would not.
    expect(await run(["connect", "--url", api, "--code", "tsc_good-code-for-this-test", "--client", "none"], io, { ...runtime(), env: { NODE_EXTRA_CA_CERTS: caFile } })).toBe(0);
    expect(output()).toContain("NODE_EXTRA_CA_CERTS");
    const dir = connectionDir();
    expect(readFileSync(join(dir, "ca.crt"), "utf8")).toBe(readFileSync(caFile, "utf8"));
    expect(JSON.parse(readFileSync(join(dir, "connection.json"), "utf8"))).toMatchObject({ caFile: "ca.crt" });
    // And from then on it needs nothing from its surroundings.
    lines = [];
    expect(await run(["check", "--dir", dir], io, runtime())).toBe(0);
  });

  it("refuses to talk to a server whose certificate it was not given the authority for — and says that is the problem", async () => {
    expect(await run(["connect", "--url", api, "--code", "tsc_good-code-for-this-test", "--client", "none"], io, runtime())).toBe(1);
    expect(output()).toMatch(/not signed by an authority this bridge trusts/);
    expect(output()).toContain("[tls]");
    // The setup code was never sent to a server it could not verify.
    expect(behaviour.seen).toEqual([]);
    expect(behaviour.codeUsed).toBe(false);
  });

  it("says the address is missing its path when what answers is the interface, not the API", async () => {
    expect(await run(["connect", "--url", origin, "--code", "tsc_good-code-for-this-test", "--cacert", caFile, "--client", "none"], io, runtime())).toBe(1);
    expect(output()).toContain("[routing]");
    expect(output()).toContain("/trace-api");
  });

  it("says nothing answered when nothing does, and that a name could not be found when it cannot", async () => {
    expect(await run(["connect", "--url", "https://localhost:1/trace-api", "--code", "tsc_x-x-x-x-x-x-x-x-x-x-x", "--client", "none"], io, runtime())).toBe(1);
    expect(output()).toContain("[network]");
    lines = [];
    expect(await run(["connect", "--url", "https://trace-does-not-exist.invalid/trace-api", "--code", "tsc_x-x-x-x-x-x-x-x-x-x-x", "--client", "none"], io, runtime())).toBe(1);
    expect(output()).toMatch(/\[(dns|network)\]/);
  }, 30_000);

  it("refuses to send a setup code over plain http to anything but this computer", async () => {
    expect(await run(["connect", "--url", "http://trace.example/trace-api", "--code", "tsc_x-x-x-x-x-x-x-x-x-x-x"], io, runtime())).toBe(1);
    expect(output()).toMatch(/TRACE is reached over https/);
    expect(behaviour.seen).toEqual([]);
  });

  it("says a setup code was already used, and what to do", async () => {
    await connect();
    lines = [];
    expect(await connect()).toBe(1);
    expect(output()).toMatch(/no longer valid: it was already used/);
    expect(output()).toContain("Settings → Integrations");
  });

  it("reports a connection that was revoked as revoked", async () => {
    await connect();
    behaviour.tokenState = "revoked";
    lines = [];
    expect(await run(["check", "--dir", connectionDir()], io, runtime())).toBe(1);
    expect(output()).toContain("What is wrong (authentication): This connection was revoked in TRACE.");
    expect(output()).not.toContain(TOKEN);
  });

  it("says so when the TRACE it reaches is from before connections existed", async () => {
    await connect();
    behaviour.hasHandshake = false;
    lines = [];
    expect(await run(["check", "--dir", connectionDir()], io, runtime())).toBe(1);
    expect(output()).toContain("(compatibility)");
    expect(output()).toContain("./deploy/trace upgrade");
  });

  it("leaves a configuration it cannot read exactly as it is, and still keeps the connection", async () => {
    mkdirSync(join(configPath(), ".."), { recursive: true });
    writeFileSync(configPath(), "{ not json");
    expect(await connect()).toBe(0);
    expect(readFileSync(configPath(), "utf8")).toBe("{ not json");
    expect(output()).toMatch(/was not changed — it is not valid JSON/);
    expect(output()).toContain("To add this connection to one yourself");
  });
});
