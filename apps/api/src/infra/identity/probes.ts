import { createSocket } from "node:dgram";
import { promises as dns } from "node:dns";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { createConnection } from "node:net";
import type { TLSSocket } from "node:tls";
import { Injectable } from "@nestjs/common";
import * as dnsPacket from "dns-packet";
import { IDENTIFICATION_PORTS, WEB_PORTS } from "./fingerprints";
import type { Observation } from "./observation";
import { normalizeMac } from "./oui";

/**
 * Looking at a device from outside, without credentials.
 *
 * Everything here reads what a host offers to anyone who asks: which of
 * a short list of service ports answer, the line its SSH server prints
 * before any key exchange, the front page and certificate of its web
 * interface, what it announces over mDNS, UPnP and NetBIOS, and its DNS
 * name. Nothing is guessed at and nothing is tried: no sign-in, no
 * default password, no SNMP community string, no path beyond `/`.
 *
 * Callers decide *which* addresses may be looked at (authorized scopes —
 * ADR 0009); this only ever contacts the one address it is given. Two
 * places could lead elsewhere and are held to the same host: an HTTP
 * redirect and a UPnP description URL are followed only when they point
 * back at the address being looked at.
 *
 * Every probe is bounded in time and size and fails to "nothing seen".
 * Certificates are read, not validated: nothing is sent that validation
 * would protect, and the point is to learn what the device presents.
 */
export interface ProbeOptions {
  /** Per-probe time limit. */
  timeoutMs?: number;
  /** Test seams: where each protocol is reached (defaults are the real ports). */
  ports?: { ssh?: number; mdns?: number; ssdp?: number; netbios?: number };
  identificationPorts?: readonly number[];
  webPorts?: readonly { port: number; tls: boolean }[];
}

const MAX_BODY = 64 * 1024;
const USER_AGENT = "TRACE-discovery (device identification; no credentials are sent)";
/** Words a front page uses about its own product. Only the matched word is kept, never the page. */
const BODY_MARKERS = /synology|diskstation|qnap|truenas|unraid|openmediavault|proxmox virtual environment|proxmox backup server|vmware esxi|pfsense|opnsense|openwrt|luci|dd-wrt|fritz!?box|routeros|mikrotik|asuswrt|nighthawk|unifi os|edgeos|idrac|integrated lights-out|megarac|pikvm|home assistant|pi-hole|octoprint|tasmota|shelly|esphome|philips hue/i;
/** mDNS TXT keys that describe the device (not its session state). */
const TXT_KEYS = new Set(["model", "md", "fn", "ty", "product", "vendor", "manufacturer", "usb_mfg", "usb_mdl", "am", "deviceid"]);
const INTERESTING_SERVICES = ["_device-info._tcp", "_smb._tcp", "_ipp._tcp", "_googlecast._tcp", "_airplay._tcp", "_hap._tcp", "_workstation._tcp", "_http._tcp", "_ssh._tcp"];

@Injectable()
export class IdentificationProbes {
  /** Everything that can be learned about one address without credentials. */
  async observe(ip: string, options: ProbeOptions = {}): Promise<Observation[]> {
    const timeoutMs = options.timeoutMs ?? 2_500;
    const ports = options.identificationPorts ?? IDENTIFICATION_PORTS;
    const sshPort = options.ports?.ssh ?? 22;
    const [open, announced, named] = await Promise.all([
      this.openPorts(ip, [...new Set([...ports, sshPort])], Math.min(timeoutMs, 900)),
      Promise.all([this.mdns(ip, options.ports?.mdns ?? 5353, timeoutMs), this.ssdp(ip, options.ports?.ssdp ?? 1900, timeoutMs), this.netbios(ip, options.ports?.netbios ?? 137, timeoutMs)]),
      this.reverseDns(ip, Math.min(timeoutMs, 1_500)),
    ]);
    const answering = new Set(open);
    const spoken = await Promise.all([
      answering.has(sshPort) ? this.sshBanner(ip, sshPort, timeoutMs) : Promise.resolve([]),
      ...(options.webPorts ?? WEB_PORTS).filter((web) => answering.has(web.port)).map((web) => this.web(ip, web.port, web.tls, timeoutMs)),
    ]);
    const observations: Observation[] = [...open.map((port) => ({ source: "port" as const, kind: "open", value: String(port) })), ...spoken.flat(), ...announced.flat(), ...named];
    // The same fact reported twice (two ports with one title) is one fact.
    const seen = new Set<string>();
    return observations.filter((o) => {
      const key = `${o.source}|${o.kind}|${o.value}`;
      return seen.has(key) ? false : (seen.add(key), true);
    });
  }

  /** Which of the ports accept a connection. Nothing is sent. */
  async openPorts(ip: string, ports: readonly number[], timeoutMs: number): Promise<number[]> {
    const results = await Promise.all(
      ports.map(
        (port) =>
          new Promise<number | undefined>((resolve) => {
            const socket = createConnection({ host: ip, port, timeout: timeoutMs });
            const finish = (answer: number | undefined) => {
              socket.removeAllListeners();
              socket.on("error", () => undefined);
              socket.destroy();
              resolve(answer);
            };
            socket.once("connect", () => finish(port));
            socket.once("timeout", () => finish(undefined));
            socket.once("error", () => finish(undefined));
          }),
      ),
    );
    return results.filter((port): port is number => port !== undefined).sort((a, b) => a - b);
  }

  /** The identification line an SSH server sends before anything else. Nothing is sent to it. */
  sshBanner(ip: string, port: number, timeoutMs: number): Promise<Observation[]> {
    return new Promise((resolve) => {
      const socket = createConnection({ host: ip, port, timeout: timeoutMs });
      let received = "";
      const finish = () => {
        socket.removeAllListeners();
        socket.on("error", () => undefined);
        socket.destroy();
        const line = received.split(/\r?\n/).find((candidate) => candidate.startsWith("SSH-"));
        if (!line) return resolve([]);
        const clean = printable(line, 200);
        const software = /^SSH-[\d.]+-(\S+)/.exec(clean)?.[1] ?? clean;
        resolve([{ source: "ssh-banner", kind: "software", value: software, detail: clean }]);
      };
      socket.on("data", (chunk: Buffer) => {
        received += chunk.toString("latin1");
        if (/SSH-[^\n]*\n/.test(received) || received.length > 1024) finish();
      });
      socket.once("timeout", finish);
      socket.once("error", finish);
      socket.once("close", finish);
    });
  }

  /** The front page of a web interface: its title, what its server calls itself, and its certificate. */
  async web(ip: string, port: number, tls: boolean, timeoutMs: number, path = "/", redirects = 1): Promise<Observation[]> {
    const page = await this.fetch(ip, port, tls, path, timeoutMs);
    if (!page) return [];
    const at = `${tls ? "https" : "http"}://${ip}:${port}${path}`;
    const observations: Observation[] = [];
    const header = (name: string) => {
      const value = page.headers[name];
      return typeof value === "string" ? printable(value, 160) : undefined;
    };
    const server = header("server");
    if (server) observations.push({ source: "http", kind: "server", value: server, detail: at });
    const realm = /realm="?([^",]+)/i.exec(header("www-authenticate") ?? "")?.[1];
    if (realm) observations.push({ source: "http", kind: "realm", value: printable(realm, 120), detail: at });
    const powered = header("x-powered-by");
    if (powered) observations.push({ source: "http", kind: "powered-by", value: powered, detail: at });
    const title = /<title[^>]*>([^<]{1,200})/i.exec(page.body)?.[1];
    if (title?.trim()) observations.push({ source: "http", kind: "title", value: printable(decodeEntities(title), 160), detail: at });
    const generator = /<meta[^>]+name=["']generator["'][^>]+content=["']([^"']{1,120})/i.exec(page.body)?.[1];
    if (generator) observations.push({ source: "http", kind: "generator", value: printable(generator, 120), detail: at });
    const marker = BODY_MARKERS.exec(page.body)?.[0];
    if (marker) observations.push({ source: "http", kind: "mentions", value: marker.toLowerCase(), detail: at });
    if (page.certificate) observations.push({ source: "tls", kind: "certificate", value: page.certificate.subject, detail: page.certificate.detail });

    // A front page that only redirects (to /login, /ui/) is followed once — on the same host and port only.
    const location = header("location");
    if (redirects > 0 && page.status >= 300 && page.status < 400 && location) {
      const next = sameOriginPath(location, ip, port, tls);
      if (next && next !== path) observations.push(...(await this.web(ip, port, tls, timeoutMs, next, redirects - 1)).filter((o) => o.source !== "tls"));
    }
    return observations;
  }

  private fetch(ip: string, port: number, tls: boolean, path: string, timeoutMs: number): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string; certificate?: { subject: string; detail: string } } | undefined> {
    return new Promise((resolve) => {
      let settled = false;
      const done = (value: Parameters<typeof resolve>[0]) => {
        if (settled) return;
        settled = true;
        resolve(value);
      };
      const options = { host: ip, port, path, method: "GET", timeout: timeoutMs, agent: false as const, headers: { "User-Agent": USER_AGENT, Accept: "text/html,*/*;q=0.5", Connection: "close" } };
      // Read, not validated: see the note at the top of this file.
      const request = tls ? httpsRequest({ ...options, rejectUnauthorized: false }) : httpRequest(options);
      request.once("response", (response) => {
        const chunks: Buffer[] = [];
        let size = 0;
        const certificate = tls ? describeCertificate(response.socket as TLSSocket) : undefined;
        const finish = () => done({ status: response.statusCode ?? 0, headers: response.headers, body: Buffer.concat(chunks).toString("utf8"), certificate });
        response.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size <= MAX_BODY) chunks.push(chunk);
          else {
            response.destroy();
            finish();
          }
        });
        response.once("end", finish);
        response.once("error", finish);
        response.once("close", finish);
      });
      request.once("timeout", () => {
        request.destroy();
        done(undefined);
      });
      request.once("error", () => done(undefined));
      request.end();
    });
  }

  /** What the host announces about itself over mDNS, asked directly (a unicast query to its port 5353). */
  async mdns(ip: string, port: number, timeoutMs: number): Promise<Observation[]> {
    const reverseName = `${ip.split(".").reverse().join(".")}.in-addr.arpa`;
    const first = await this.dnsExchange(ip, port, [{ type: "PTR", name: "_services._dns-sd._udp.local" }, { type: "PTR", name: reverseName }], Math.min(timeoutMs, 1_200));
    const observations: Observation[] = [];
    const services = new Set<string>();
    const collect = (records: dnsPacket.Answer[]) => {
      for (const record of records) {
        if (record.type === "PTR" && typeof record.data === "string") {
          if (record.name === "_services._dns-sd._udp.local") services.add(record.data.replace(/\.local\.?$/, ""));
          else if (record.name === reverseName) observations.push({ source: "mdns", kind: "hostname", value: printable(record.data, 120) });
          else observations.push({ source: "mdns", kind: "instance", value: printable(record.data.replace(/\._[a-z0-9-]+\._(tcp|udp)\.local\.?$/i, ""), 120), detail: record.name.replace(/\.local\.?$/, "") });
        } else if (record.type === "SRV" && record.data && typeof record.data === "object" && "target" in record.data) {
          observations.push({ source: "mdns", kind: "hostname", value: printable(String(record.data.target), 120) });
        } else if (record.type === "TXT" && Array.isArray(record.data)) {
          for (const entry of record.data) {
            const text = printable(Buffer.isBuffer(entry) ? entry.toString("utf8") : String(entry), 160);
            if (TXT_KEYS.has(text.split("=")[0].toLowerCase())) observations.push({ source: "mdns", kind: "txt", value: text, detail: record.name.replace(/^.*?\._/, "_").replace(/\.local\.?$/, "") });
          }
        }
      }
    };
    collect(first);
    for (const service of services) observations.push({ source: "mdns", kind: "service", value: service });
    const wanted = INTERESTING_SERVICES.filter((service) => services.has(service) || service === "_device-info._tcp").slice(0, 6);
    if (services.size > 0 && wanted.length > 0) {
      collect(await this.dnsExchange(ip, port, wanted.map((service) => ({ type: "PTR" as const, name: `${service}.local` })), Math.min(timeoutMs, 1_200)));
    }
    return observations;
  }

  private dnsExchange(ip: string, port: number, questions: { type: "PTR"; name: string }[], waitMs: number): Promise<dnsPacket.Answer[]> {
    return new Promise((resolve) => {
      const socket = createSocket("udp4");
      const records: dnsPacket.Answer[] = [];
      const timer = setTimeout(() => finish(), waitMs);
      const finish = () => {
        clearTimeout(timer);
        socket.removeAllListeners();
        socket.on("error", () => undefined);
        try {
          socket.close();
        } catch {
          // already closed
        }
        resolve(records);
      };
      socket.on("error", finish);
      socket.on("message", (message, sender) => {
        if (sender.address !== ip) return; // only the host that was asked
        try {
          const packet = dnsPacket.decode(message);
          records.push(...(packet.answers ?? []), ...(packet.additionals ?? []));
        } catch {
          // not DNS: ignored
        }
      });
      try {
        socket.send(dnsPacket.encode({ type: "query", id: 0, flags: 0, questions: questions.map((question) => ({ ...question, class: "IN" as const })) }), port, ip, (error) => error && finish());
      } catch {
        finish();
      }
    });
  }

  /** What the host says about itself over UPnP, asked directly (a unicast M-SEARCH), plus its own description document. */
  async ssdp(ip: string, port: number, timeoutMs: number): Promise<Observation[]> {
    const replies = await this.udpExchange(ip, port, Buffer.from(`M-SEARCH * HTTP/1.1\r\nHOST: ${ip}:${port}\r\nMAN: "ssdp:discover"\r\nMX: 1\r\nST: ssdp:all\r\n\r\n`), Math.min(timeoutMs, 1_300));
    const observations: Observation[] = [];
    let description: URL | undefined;
    for (const reply of replies) {
      const text = reply.toString("latin1");
      const header = (name: string) => new RegExp(`^${name}:\\s*(.+)$`, "im").exec(text)?.[1]?.trim();
      const server = header("SERVER");
      if (server) observations.push({ source: "ssdp", kind: "server", value: printable(server, 160) });
      const type = header("ST") ?? header("NT");
      if (type && /:device:/i.test(type)) observations.push({ source: "ssdp", kind: "device-type", value: printable(type, 160) });
      const location = header("LOCATION");
      if (location && !description) {
        try {
          const url = new URL(location);
          // Only the device's own description — never a URL that leads to another host.
          if (url.protocol === "http:" && url.hostname === ip) description = url;
        } catch {
          // not a URL
        }
      }
    }
    if (description) {
      const page = await this.fetch(ip, Number(description.port || 80), false, `${description.pathname}${description.search}`, timeoutMs);
      const field = (tag: string) => {
        const value = new RegExp(`<${tag}>([^<]{1,200})</${tag}>`, "i").exec(page?.body ?? "")?.[1];
        return value ? printable(decodeEntities(value), 160) : undefined;
      };
      for (const [tag, kind] of [["friendlyName", "friendly-name"], ["manufacturer", "manufacturer"], ["modelName", "model"], ["modelNumber", "model-number"], ["serialNumber", "serial"], ["UDN", "udn"], ["deviceType", "device-type"]] as const) {
        const value = field(tag);
        if (value) observations.push({ source: "ssdp", kind, value });
      }
    }
    return observations;
  }

  /** The NetBIOS names a host registers (its computer name and workgroup), and the hardware address it reports. */
  async netbios(ip: string, port: number, timeoutMs: number): Promise<Observation[]> {
    const query = Buffer.concat([Buffer.from([0x54, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x20]), Buffer.from(`CK${"A".repeat(30)}`, "ascii"), Buffer.from([0x00, 0x00, 0x21, 0x00, 0x01])]);
    const [reply] = await this.udpExchange(ip, port, query, Math.min(timeoutMs, 1_000), 1);
    if (!reply || reply.length < 57) return [];
    const count = reply[56];
    const observations: Observation[] = [];
    let offset = 57;
    for (let index = 0; index < count && offset + 18 <= reply.length; index++, offset += 18) {
      const name = reply.subarray(offset, offset + 15).toString("latin1").trim();
      const suffix = reply[offset + 15];
      const group = (reply[offset + 16] & 0x80) !== 0;
      if (suffix !== 0x00 || !/^[\w .-]+$/.test(name)) continue;
      observations.push({ source: "netbios", kind: group ? "workgroup" : "hostname", value: name });
    }
    const mac = offset + 6 <= reply.length ? normalizeMac(reply.subarray(offset, offset + 6).toString("hex")) : undefined;
    if (mac) observations.push({ source: "netbios", kind: "hardware-address", value: mac });
    return observations;
  }

  private udpExchange(ip: string, port: number, message: Buffer, waitMs: number, stopAfter = 12): Promise<Buffer[]> {
    return new Promise((resolve) => {
      const socket = createSocket("udp4");
      const replies: Buffer[] = [];
      const timer = setTimeout(() => finish(), waitMs);
      const finish = () => {
        clearTimeout(timer);
        socket.removeAllListeners();
        socket.on("error", () => undefined);
        try {
          socket.close();
        } catch {
          // already closed
        }
        resolve(replies);
      };
      socket.on("error", finish);
      socket.on("message", (reply, sender) => {
        if (sender.address !== ip) return;
        replies.push(reply.subarray(0, 4096));
        if (replies.length >= stopAfter) finish();
      });
      try {
        socket.send(message, port, ip, (error) => error && finish());
      } catch {
        finish();
      }
    });
  }

  /** The name DNS gives for the address, if it gives one. */
  async reverseDns(ip: string, timeoutMs: number): Promise<Observation[]> {
    try {
      const names = await Promise.race([dns.reverse(ip), new Promise<string[]>((resolve) => setTimeout(() => resolve([]), timeoutMs))]);
      return names.filter((name) => name && !name.includes(ip)).slice(0, 2).map((name) => ({ source: "reverse-dns" as const, kind: "hostname", value: printable(name, 120) }));
    } catch {
      return [];
    }
  }
}

function describeCertificate(socket: TLSSocket): { subject: string; detail: string } | undefined {
  try {
    const certificate = socket.getPeerCertificate();
    if (!certificate || Object.keys(certificate).length === 0) return undefined;
    const names = (subject: { CN?: string | string[]; O?: string | string[] } | undefined) => [subject?.CN ? `CN=${String(subject.CN)}` : "", subject?.O ? `O=${String(subject.O)}` : ""].filter(Boolean).join("; ");
    const subject = names(certificate.subject);
    if (!subject) return undefined;
    return { subject: printable(subject, 200), detail: printable(`issued by ${names(certificate.issuer) || "unknown"}${certificate.subjectaltname ? `; names ${certificate.subjectaltname}` : ""}`, 300) };
  } catch {
    return undefined;
  }
}

/** A path on the same host and port, or undefined when a redirect leads anywhere else. */
function sameOriginPath(location: string, ip: string, port: number, tls: boolean): string | undefined {
  if (location.startsWith("/") && !location.startsWith("//")) return location.slice(0, 512);
  try {
    const url = new URL(location);
    const samePort = Number(url.port || (url.protocol === "https:" ? 443 : 80)) === port;
    if (url.hostname === ip && samePort && url.protocol === (tls ? "https:" : "http:")) return `${url.pathname}${url.search}`.slice(0, 512);
  } catch {
    // not a URL
  }
  return undefined;
}

/** What a device sends is untrusted text: keep it short, single-line and printable. */
function printable(value: string, max: number): string {
  return value.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
}

function decodeEntities(value: string): string {
  return value.replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&nbsp;/g, " ");
}
