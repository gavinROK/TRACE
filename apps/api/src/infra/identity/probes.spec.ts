import { execFileSync } from "node:child_process";
import { createSocket, type Socket as UdpSocket } from "node:dgram";
import { mkdtempSync, readFileSync } from "node:fs";
import { createServer as createHttpServer, type Server as HttpServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { createServer as createTcpServer, type Server as TcpServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as dnsPacket from "dns-packet";
import { IdentificationProbes } from "./probes";

/**
 * Real sockets, on this machine: each test stands up the thing a device
 * would be — an SSH server's first line, a web interface, an mDNS, UPnP
 * or NetBIOS responder — and checks what the probe reads from it, and
 * what it refuses to do.
 */
const HOST = "127.0.0.1";
const closers: (() => void)[] = [];
const listen = (server: TcpServer | HttpServer): Promise<number> =>
  new Promise((resolve) => {
    // A probe hangs up as soon as it has what it came for; a reset on the server's side of that is expected.
    server.on("connection", (socket) => socket.on("error", () => undefined));
    server.listen(0, HOST, () => (closers.push(() => server.close()), resolve((server.address() as AddressInfo).port)));
  });
const udp = (onMessage: (message: Buffer, reply: (data: Buffer) => void, socket: UdpSocket) => void): Promise<number> =>
  new Promise((resolve) => {
    const socket = createSocket("udp4");
    socket.on("message", (message, sender) => onMessage(message, (data) => socket.send(data, sender.port, sender.address), socket));
    socket.bind(0, HOST, () => (closers.push(() => socket.close()), resolve(socket.address().port)));
  });
const web = (handler: Parameters<typeof createHttpServer>[1]) => listen(createHttpServer(handler));
const probes = new IdentificationProbes();
const values = (observations: { source: string; kind: string; value: string }[], source: string, kind: string) => observations.filter((o) => o.source === source && o.kind === kind).map((o) => o.value);

afterEach(() => {
  while (closers.length) closers.pop()?.();
});

describe("identification probes (real sockets)", () => {
  it("reads which ports answer, and sends nothing to them", async () => {
    let received = 0;
    const listening = await listen(createTcpServer((socket) => socket.on("data", (chunk) => (received += chunk.length))));
    const closed = await listen(createTcpServer());
    closers.pop()?.(); // close it again: a port nothing listens on

    expect(await probes.openPorts(HOST, [listening, closed], 500)).toEqual([listening]);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(received).toBe(0);
  });

  it("reads an SSH server's identification line without sending it anything", async () => {
    let received = 0;
    const port = await listen(
      createTcpServer((socket) => {
        socket.on("data", (chunk) => (received += chunk.length));
        socket.write("SSH-2.0-OpenSSH_9.6p1 Ubuntu-3ubuntu13.5\r\n");
      }),
    );

    expect(await probes.sshBanner(HOST, port, 1_000)).toEqual([{ source: "ssh-banner", kind: "software", value: "OpenSSH_9.6p1", detail: "SSH-2.0-OpenSSH_9.6p1 Ubuntu-3ubuntu13.5" }]);
    expect(received).toBe(0);
  });

  it("gives up quietly on something that is not SSH, or says nothing", async () => {
    const chatty = await listen(createTcpServer((socket) => socket.write("220 mail.example ESMTP\r\n")));
    const silent = await listen(createTcpServer());

    expect(await probes.sshBanner(HOST, chatty, 300)).toEqual([]);
    expect(await probes.sshBanner(HOST, silent, 300)).toEqual([]);
  });

  it("reads a web interface's title, server and realm from its front page only — one request, to /, with no credentials", async () => {
    const requests: { url?: string; authorization?: string; cookie?: string }[] = [];
    const port = await web((request, response) => {
      requests.push({ url: request.url, authorization: request.headers.authorization, cookie: request.headers.cookie });
      response.writeHead(200, { Server: "nginx", "WWW-Authenticate": 'Basic realm="DiskStation"', "Content-Type": "text/html" });
      response.end("<html><head><title>Synology&nbsp;DiskStation - nas01</title></head><body>ok</body></html>");
    });

    const seen = await probes.web(HOST, port, false, 1_000);

    expect(values(seen, "http", "title")).toEqual(["Synology DiskStation - nas01"]);
    expect(values(seen, "http", "server")).toEqual(["nginx"]);
    expect(values(seen, "http", "realm")).toEqual(["DiskStation"]);
    expect(values(seen, "http", "mentions")).toEqual(["synology"]);
    expect(requests).toEqual([{ url: "/", authorization: undefined, cookie: undefined }]);
  });

  it("follows a redirect once, and only on the same host and port — never to another host", async () => {
    const elsewhere: string[] = [];
    const other = await web((request, response) => (elsewhere.push(request.url ?? ""), response.end("<title>somewhere else</title>")));
    const requests: string[] = [];
    const port = await web((request, response) => {
      requests.push(request.url ?? "");
      if (request.url === "/") return response.writeHead(302, { Location: "/ui/login" }).end();
      if (request.url === "/ui/login") return response.end("<title>pfSense - Login</title>");
      response.writeHead(302, { Location: "/loop" }).end();
    });
    const leaving = await web((_request, response) => response.writeHead(302, { Location: `http://${HOST}:${other}/` }).end());
    const offHost = await web((_request, response) => response.writeHead(302, { Location: "http://169.254.169.254/latest/meta-data/" }).end());

    expect(values(await probes.web(HOST, port, false, 1_000), "http", "title")).toEqual(["pfSense - Login"]);
    expect(requests).toEqual(["/", "/ui/login"]);
    expect(await probes.web(HOST, leaving, false, 1_000)).toEqual([]); // a different port is a different service: not followed
    expect(await probes.web(HOST, offHost, false, 1_000)).toEqual([]);
    expect(elsewhere).toEqual([]);
  });

  it("reads at most a bounded amount of a page, and keeps only single-line printable text from it", async () => {
    const port = await web((_request, response) => {
      response.writeHead(200, { Server: "an   oddly    spaced\tserver" });
      response.write(`<title>Router\n\u0000 admin</title>${"x".repeat(200_000)}`);
      response.end("<title>never read</title>");
    });

    const seen = await probes.web(HOST, port, false, 1_500);

    expect(values(seen, "http", "title")).toEqual(["Router admin"]);
    expect(values(seen, "http", "server")).toEqual(["an oddly spaced server"]);
  });

  it("reads what a self-signed certificate says, without trusting or needing to trust it", async () => {
    let dir: string;
    try {
      dir = mkdtempSync(join(tmpdir(), "trace-cert-"));
      execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-keyout", join(dir, "k.pem"), "-out", join(dir, "c.pem"), "-subj", "/CN=pve01.lan/O=Proxmox Virtual Environment"], { stdio: "ignore" });
    } catch {
      return; // no openssl on this machine: nothing to stand a TLS server up with
    }
    const server = createHttpsServer({ key: readFileSync(join(dir, "k.pem")), cert: readFileSync(join(dir, "c.pem")) }, (_request, response) => response.end("<title>pve01 - Proxmox Virtual Environment</title>"));
    const port = await listen(server as unknown as HttpServer);

    const seen = await probes.web(HOST, port, true, 2_000);

    expect(values(seen, "tls", "certificate")).toEqual(["CN=pve01.lan; O=Proxmox Virtual Environment"]);
    expect(values(seen, "http", "title")).toEqual(["pve01 - Proxmox Virtual Environment"]);
  });

  it("asks a host what it announces over mDNS: services, its name, and what it says about its model", async () => {
    const port = await udp((message, reply) => {
      const query = dnsPacket.decode(message);
      const asked = new Set((query.questions ?? []).map((question) => question.name));
      const answers: dnsPacket.Answer[] = [];
      if (asked.has("_services._dns-sd._udp.local")) {
        answers.push({ type: "PTR", name: "_services._dns-sd._udp.local", data: "_smb._tcp.local" }, { type: "PTR", name: "_services._dns-sd._udp.local", data: "_device-info._tcp.local" });
        answers.push({ type: "PTR", name: "1.0.0.127.in-addr.arpa", data: "nas01.local" });
      }
      if (asked.has("_device-info._tcp.local")) {
        answers.push({ type: "PTR", name: "_device-info._tcp.local", data: "nas01._device-info._tcp.local" });
        answers.push({ type: "TXT", name: "nas01._device-info._tcp.local", data: [Buffer.from("model=DS920+"), Buffer.from("sessionid=abc123")] });
      }
      reply(dnsPacket.encode({ type: "response", id: 0, answers }));
    });

    const seen = await probes.mdns(HOST, port, 1_000);

    expect(values(seen, "mdns", "service").sort()).toEqual(["_device-info._tcp", "_smb._tcp"]);
    expect(values(seen, "mdns", "hostname")).toEqual(["nas01.local"]);
    expect(values(seen, "mdns", "txt")).toEqual(["model=DS920+"]); // session state is not a description of the device
  });

  it("asks a host for its UPnP description — and fetches it only from that same host", async () => {
    const fetched: string[] = [];
    const descriptionPort = await web((request, response) => {
      fetched.push(request.url ?? "");
      response.end("<root><device><deviceType>urn:schemas-upnp-org:device:InternetGatewayDevice:1</deviceType><friendlyName>Home Router</friendlyName><manufacturer>NETGEAR</manufacturer><modelName>Nighthawk R7000</modelName><serialNumber>SN123</serialNumber><UDN>uuid:1234</UDN></device></root>");
    });
    const reply = (location: string) => Buffer.from(`HTTP/1.1 200 OK\r\nST: upnp:rootdevice\r\nSERVER: Linux/3.4 UPnP/1.0 NETGEAR/1.0\r\nLOCATION: ${location}\r\nUSN: uuid:1234::upnp:rootdevice\r\n\r\n`);
    const honest = await udp((_message, send) => send(reply(`http://${HOST}:${descriptionPort}/rootDesc.xml`)));
    const lying = await udp((_message, send) => send(reply("http://169.254.169.254/latest/meta-data/")));

    const seen = await probes.ssdp(HOST, honest, 1_000);
    expect(values(seen, "ssdp", "server")).toEqual(["Linux/3.4 UPnP/1.0 NETGEAR/1.0"]);
    expect(values(seen, "ssdp", "manufacturer")).toEqual(["NETGEAR"]);
    expect(values(seen, "ssdp", "model")).toEqual(["Nighthawk R7000"]);
    expect(values(seen, "ssdp", "device-type")).toEqual(["urn:schemas-upnp-org:device:InternetGatewayDevice:1"]);
    expect(values(seen, "ssdp", "udn")).toEqual(["uuid:1234"]);
    expect(fetched).toEqual(["/rootDesc.xml"]);

    const fromLiar = await probes.ssdp(HOST, lying, 1_000);
    expect(values(fromLiar, "ssdp", "server")).toHaveLength(1); // what it said is kept…
    expect(values(fromLiar, "ssdp", "manufacturer")).toEqual([]); // …but the URL it pointed to is not fetched
  });

  it("reads a host's NetBIOS name, workgroup and the hardware address it reports", async () => {
    const entry = (name: string, suffix: number, group: boolean) => Buffer.concat([Buffer.from(name.padEnd(15, " "), "latin1"), Buffer.from([suffix, group ? 0x84 : 0x04, 0x00])]);
    const port = await udp((message, reply) => {
      const header = Buffer.concat([message.subarray(0, 2), Buffer.from([0x84, 0x00, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00]), message.subarray(12, 46), Buffer.from([0x00, 0x21, 0x00, 0x01, 0, 0, 0, 0, 0, 0])]);
      reply(Buffer.concat([header, Buffer.from([3]), entry("NAS01", 0x00, false), entry("WORKGROUP", 0x00, true), entry("NAS01", 0x20, false), Buffer.from("001132aabbcc", "hex")]));
    });

    expect(await probes.netbios(HOST, port, 1_000)).toEqual([
      { source: "netbios", kind: "hostname", value: "NAS01" },
      { source: "netbios", kind: "workgroup", value: "WORKGROUP" },
      { source: "netbios", kind: "hardware-address", value: "00:11:32:AA:BB:CC" },
    ]);
  });

  it("puts it together for one address: what answers, what it says, what it announces — each fact once, nothing thrown when most of it is silent", async () => {
    const ssh = await listen(createTcpServer((socket) => socket.write("SSH-2.0-dropbear_2022.83\r\n")));
    const http = await web((_request, response) => response.end("<title>OpenWrt - LuCI</title>"));
    const dead = await udp(() => undefined);

    const seen = await probes.observe(HOST, { timeoutMs: 600, ports: { ssh, mdns: dead, ssdp: dead, netbios: dead }, identificationPorts: [http], webPorts: [{ port: http, tls: false }] });

    expect(values(seen, "port", "open").map(Number).sort((a, b) => a - b)).toEqual([ssh, http].sort((a, b) => a - b));
    expect(values(seen, "ssh-banner", "software")).toEqual(["dropbear_2022.83"]);
    expect(values(seen, "http", "title")).toEqual(["OpenWrt - LuCI"]);
    expect(new Set(seen.map((o) => `${o.source}|${o.kind}|${o.value}`)).size).toBe(seen.length);
  });
});
