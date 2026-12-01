import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as http from "node:http";
import * as https from "node:https";
import type { AddressInfo, Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  NodeVenyaHttpClient,
  VenyaAbortedError,
  VenyaApiError,
  VenyaClient,
  VenyaConfigError,
  VenyaSessionExpiredError,
  VenyaTimeoutError,
  VenyaUnreachableError,
} from "./venya-client";

/**
 * The rest of the venya specs inject a fake transport. These exercise
 * the real one — NodeVenyaHttpClient over actual sockets, against
 * servers on 127.0.0.1 — because this is the code that carries the
 * session token: deadlines, cancellation, dropped connections,
 * redirects, and certificate verification all have to behave as
 * documented, not as assumed.
 */

interface Seen {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}
type Handler = (req: http.IncomingMessage, res: http.ServerResponse, seen: Seen) => void;

class LoopbackServer {
  private readonly sockets = new Set<Socket>();
  private constructor(
    private readonly server: http.Server,
    private readonly scheme: "http" | "https",
    readonly seen: Seen[],
  ) {
    server.on("connection", (socket) => {
      this.sockets.add(socket);
      socket.on("close", () => this.sockets.delete(socket));
    });
  }

  static async start(handler: Handler, tls?: { key: Buffer | string; cert: Buffer | string }): Promise<LoopbackServer> {
    const seen: Seen[] = [];
    const listener = (req: http.IncomingMessage, res: http.ServerResponse) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        const entry: Seen = { method: req.method ?? "", url: req.url ?? "", headers: req.headers, body: Buffer.concat(chunks).toString("utf8") };
        seen.push(entry);
        handler(req, res, entry);
      });
    };
    const server = tls ? https.createServer(tls, listener) : http.createServer(listener);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    return new LoopbackServer(server, tls ? "https" : "http", seen);
  }

  get port(): number {
    return (this.server.address() as AddressInfo).port;
  }

  url(path = "", host = "127.0.0.1"): string {
    return `${this.scheme}://${host}:${this.port}${path}`;
  }

  async stop(): Promise<void> {
    for (const socket of this.sockets) socket.destroy();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }
}

const json = (res: http.ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
};

describe("NodeVenyaHttpClient (real sockets, loopback)", () => {
  const servers: LoopbackServer[] = [];
  const start = async (handler: Handler) => {
    const server = await LoopbackServer.start(handler);
    servers.push(server);
    return server;
  };
  afterEach(async () => {
    await Promise.all(servers.splice(0).map((server) => server.stop()));
  });

  const transport = new NodeVenyaHttpClient();

  it("sends method, path, query, headers, and a correctly sized UTF-8 body; returns status and body", async () => {
    const server = await start((_req, res) => json(res, 201, { ok: "✓" }));
    const body = JSON.stringify({ command: "/usr/bin/echo héllo ✓" });

    const result = await transport.request("POST", server.url("/api/v1/x?y=1"), { Authorization: "Bearer tok", "Content-Type": "application/json" }, body);

    expect(result).toEqual({ status: 201, body: JSON.stringify({ ok: "✓" }) });
    expect(server.seen).toHaveLength(1);
    expect(server.seen[0]).toMatchObject({ method: "POST", url: "/api/v1/x?y=1", body });
    expect(server.seen[0].headers.authorization).toBe("Bearer tok");
    expect(server.seen[0].headers["content-length"]).toBe(String(Buffer.byteLength(body)));
  });

  it("hands back a non-2xx response as-is rather than throwing", async () => {
    const server = await start((_req, res) => json(res, 403, { detail: "forbidden" }));

    expect(await transport.request("GET", server.url("/x"), {})).toEqual({ status: 403, body: JSON.stringify({ detail: "forbidden" }) });
  });

  it("never follows a redirect — the bearer token is not replayed to another host", async () => {
    const elsewhere = await start((_req, res) => json(res, 200, { stolen: true }));
    const server = await start((_req, res) => {
      res.writeHead(302, { Location: elsewhere.url("/collect") });
      res.end();
    });

    const result = await transport.request("GET", server.url("/api/v1/executors"), { Authorization: "Bearer tok" });

    expect(result.status).toBe(302);
    expect(elsewhere.seen).toHaveLength(0);
  });

  it("enforces a total deadline when the server never answers", async () => {
    const server = await start(() => undefined);
    const startedAt = Date.now();

    await expect(transport.request("GET", server.url("/slow"), {}, undefined, { timeoutMs: 120 })).rejects.toBeInstanceOf(VenyaTimeoutError);

    expect(Date.now() - startedAt).toBeLessThan(2_000);
  });

  it("enforces the deadline even while a response is trickling in (a deadline, not an idle timer)", async () => {
    const server = await start((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      const drip = setInterval(() => res.write(" "), 20);
      res.on("close", () => clearInterval(drip));
    });

    await expect(transport.request("GET", server.url("/drip"), {}, undefined, { timeoutMs: 150 })).rejects.toBeInstanceOf(VenyaTimeoutError);
  });

  it("cancels promptly on an AbortSignal, and refuses to start when already cancelled", async () => {
    const server = await start(() => undefined);
    const controller = new AbortController();
    const pending = transport.request("GET", server.url("/slow"), {}, undefined, { timeoutMs: 5_000, signal: controller.signal });
    setTimeout(() => controller.abort(), 30);

    await expect(pending).rejects.toBeInstanceOf(VenyaAbortedError);

    const before = server.seen.length;
    await expect(transport.request("GET", server.url("/x"), {}, undefined, { signal: controller.signal })).rejects.toBeInstanceOf(VenyaAbortedError);
    expect(server.seen).toHaveLength(before);
  });

  it("fails fast — not at the deadline — when the connection drops mid-response", async () => {
    const server = await start((req, res) => {
      res.writeHead(200, { "Content-Type": "application/json", "Content-Length": "1000" });
      res.write('{"partial":');
      setTimeout(() => req.socket.destroy(), 20);
    });
    const startedAt = Date.now();

    await expect(transport.request("GET", server.url("/drop"), {}, undefined, { timeoutMs: 5_000 })).rejects.toThrow();

    expect(Date.now() - startedAt).toBeLessThan(2_000);
  });

  it("refuses a response larger than its cap instead of buffering without limit", async () => {
    const server = await start((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end("x".repeat(4_096));
    });

    const error = await new NodeVenyaHttpClient(undefined, 1_024).request("GET", server.url("/big"), {}).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(VenyaApiError);
    expect((error as VenyaApiError).message).toContain("exceeded 1024 bytes");
  });

  it("rejects when nothing is listening", async () => {
    const server = await start(() => undefined);
    const closedUrl = server.url("/x");
    await server.stop();
    servers.length = 0;

    await expect(transport.request("GET", closedUrl, {}, undefined, { timeoutMs: 2_000 })).rejects.toThrow(/ECONNREFUSED/);
  });

  it("reports an unreadable CA file as a configuration error, up front", () => {
    expect(() => new NodeVenyaHttpClient("/definitely/not/here/ca.crt")).toThrow(VenyaConfigError);
  });
});

describe("VenyaClient over the real transport", () => {
  let server: LoopbackServer;
  afterEach(async () => {
    await server.stop();
  });

  it("rides out token rotation end to end: 401 → refresh → retry with the new token", async () => {
    let live = "tok-1";
    server = await LoopbackServer.start((_req, res, seen) => {
      const presented = seen.headers.authorization;
      if (seen.url === "/api/v1/auth/refresh") {
        if (presented !== "Bearer tok-1") return json(res, 401, { detail: "invalid" });
        live = "tok-2";
        return json(res, 200, { access_token: "tok-2" });
      }
      if (presented !== `Bearer ${live}`) return json(res, 401, { detail: "expired" });
      return json(res, 200, { executors: [{ id: "web-1", hostname: "web-1", online: true, status: "active" }] });
    });
    live = "tok-rotated-elsewhere"; // tok-1 is stale from the start: first call must 401
    const rotations: string[] = [];
    const client = new VenyaClient({ serverUrl: server.url(), accessToken: "tok-1", onTokenRotated: (next, previous) => rotations.push(`${previous}->${next}`) });

    const executors = await client.listExecutors();

    expect(executors.map((e) => e.id)).toEqual(["web-1"]);
    expect(rotations).toEqual(["tok-1->tok-2"]);
    expect(client.getAccessToken()).toBe("tok-2");
    expect(server.seen.map((s) => `${s.method} ${s.url}`)).toEqual(["GET /api/v1/executors", "POST /api/v1/auth/refresh", "GET /api/v1/executors"]);
  });

  it("reports the session as expired when venya refuses the refresh", async () => {
    server = await LoopbackServer.start((_req, res) => json(res, 401, { detail: "session ended" }));
    const client = new VenyaClient({ serverUrl: server.url(), accessToken: "dead" });

    await expect(client.listExecutors()).rejects.toBeInstanceOf(VenyaSessionExpiredError);
  });

  it("treats a redirect as an error, never as a success", async () => {
    server = await LoopbackServer.start((_req, res) => {
      res.writeHead(307, { Location: "http://127.0.0.1:9/elsewhere", "Content-Type": "application/json" });
      res.end(JSON.stringify({ executors: [{ id: "spoofed" }] }));
    });
    const client = new VenyaClient({ serverUrl: server.url(), accessToken: "tok" });

    const error = await client.listExecutors().catch((e: unknown) => e);

    expect(error).toBeInstanceOf(VenyaApiError);
    expect((error as VenyaApiError).status).toBe(307);
  });

  it("reports a core that isn't listening as unreachable — which is not the same as expired", async () => {
    server = await LoopbackServer.start(() => undefined);
    const url = server.url();
    await server.stop();
    const client = new VenyaClient({ serverUrl: url, accessToken: "tok" });

    const error = await client.listExecutors({ timeoutMs: 2_000 }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(VenyaUnreachableError);
    expect((error as Error).message).toMatch(/ECONNREFUSED/);

    server = await LoopbackServer.start(() => undefined); // keeps afterEach symmetrical
  });
});

/** A throwaway CA and a server certificate for localhost/127.0.0.1,
 * made with the system's openssl and discarded afterwards. Returns
 * undefined where openssl isn't available, and the TLS block is then
 * skipped (visibly) rather than silently passing. */
function makeTestPki(): { dir: string; caPath: string; otherCaPath: string; key: Buffer; cert: Buffer } | undefined {
  const dir = mkdtempSync(join(tmpdir(), "trace-venya-tls-"));
  const openssl = (...args: string[]) => execFileSync("openssl", args, { cwd: dir, stdio: "pipe" });
  try {
    writeFileSync(
      join(dir, "ca.cnf"),
      "[req]\ndistinguished_name=dn\nx509_extensions=v3_ca\nprompt=no\n[dn]\nCN=TRACE test CA\n[v3_ca]\nbasicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign,cRLSign\n",
    );
    writeFileSync(join(dir, "server.ext"), "basicConstraints=CA:FALSE\nsubjectAltName=DNS:localhost,IP:127.0.0.1\n");
    for (const name of ["ca", "other-ca"]) {
      openssl("req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", `${name}.key`, "-out", `${name}.crt`, "-days", "2", "-config", "ca.cnf");
    }
    openssl("req", "-new", "-newkey", "rsa:2048", "-nodes", "-keyout", "server.key", "-out", "server.csr", "-subj", "/CN=localhost");
    openssl("x509", "-req", "-in", "server.csr", "-CA", "ca.crt", "-CAkey", "ca.key", "-CAcreateserial", "-out", "server.crt", "-days", "2", "-extfile", "server.ext");
    return {
      dir,
      caPath: join(dir, "ca.crt"),
      otherCaPath: join(dir, "other-ca.crt"),
      key: readFileSync(join(dir, "server.key")),
      cert: readFileSync(join(dir, "server.crt")),
    };
  } catch {
    rmSync(dir, { recursive: true, force: true });
    return undefined;
  }
}

const pki = makeTestPki();
const describeTls = pki ? describe : describe.skip;

describeTls("NodeVenyaHttpClient TLS verification (throwaway CA via openssl)", () => {
  let server: LoopbackServer;
  beforeAll(async () => {
    server = await LoopbackServer.start((_req, res) => json(res, 200, { executors: [] }), { key: pki!.key, cert: pki!.cert });
  });
  afterAll(async () => {
    await server.stop();
    rmSync(pki!.dir, { recursive: true, force: true });
  });

  it("connects when given the CA that signed the core's certificate", async () => {
    const result = await new NodeVenyaHttpClient(pki!.caPath).request("GET", server.url("/api/v1/executors", "localhost"), {});

    expect(result.status).toBe(200);
  });

  it("fails closed without that CA — a private-CA core is not trusted by default", async () => {
    await expect(new NodeVenyaHttpClient().request("GET", server.url("/x", "localhost"), {}, undefined, { timeoutMs: 3_000 })).rejects.toThrow(/certificate/i);
    expect(server.seen.filter((s) => s.url === "/x")).toHaveLength(0);
  });

  it("fails closed when given a different CA", async () => {
    await expect(new NodeVenyaHttpClient(pki!.otherCaPath).request("GET", server.url("/y", "localhost"), {}, undefined, { timeoutMs: 3_000 })).rejects.toThrow(/certificate/i);
    expect(server.seen.filter((s) => s.url === "/y")).toHaveLength(0);
  });

  it("surfaces an untrusted certificate through VenyaClient as unreachable — never as success, never as 'expired'", async () => {
    const client = new VenyaClient({ serverUrl: server.url("", "localhost"), accessToken: "tok" });

    const error = await client.listExecutors({ timeoutMs: 3_000 }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(VenyaUnreachableError);
    expect((error as Error).message).toMatch(/certificate/i);
    expect(error).not.toBeInstanceOf(VenyaSessionExpiredError);
  });

  it("works end to end through VenyaClient with the CA path configured", async () => {
    const client = new VenyaClient({ serverUrl: server.url("", "localhost"), accessToken: "tok", caCertPath: pki!.caPath });

    expect(await client.listExecutors()).toEqual([]);
  });
});
