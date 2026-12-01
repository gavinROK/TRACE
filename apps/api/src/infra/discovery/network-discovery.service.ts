import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { networkInterfaces } from "node:os";
import { promisify } from "node:util";
import { BadRequestException, Injectable } from "@nestjs/common";

const execFileAsync = promisify(execFile);
const IPV4_PATTERN = /^(\d{1,3}\.){3}\d{1,3}$/;
const CIDR_PATTERN = /^(\d{1,3}\.){3}\d{1,3}\/\d{1,2}$/;

/** Pure IPv4 containment check — no I/O. Used by onboarding to refuse a
 * target outside the subnet TRACE's own machine was actually found on
 * (PRODUCT_SPEC.md section 6's "explicitly authorized" boundary,
 * extended from scanning to onboarding). Throws on a malformed CIDR
 * rather than silently returning false, so a bug upstream (e.g. a null
 * subnet) fails loudly instead of quietly "authorizing" nothing. */
export function isIpWithinCidr(ip: string, cidr: string): boolean {
  if (!IPV4_PATTERN.test(ip)) return false;
  if (!CIDR_PATTERN.test(cidr)) {
    throw new Error(`"${cidr}" is not a valid IPv4 CIDR range`);
  }
  const [network, prefixStr] = cidr.split("/");
  const prefix = Number(prefixStr);
  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
  return (toUint32(ip) & mask) === (toUint32(network) & mask);
}

function toUint32(ip: string): number {
  const octets = ip.split(".").map(Number);
  return ((octets[0] << 24) | (octets[1] << 16) | (octets[2] << 8) | octets[3]) >>> 0;
}

function fromUint32(value: number): string {
  return [value >>> 24, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff].join(".");
}

function rangeOf(cidr: string): { first: number; last: number; prefix: number } {
  if (!CIDR_PATTERN.test(cidr)) throw new Error(`"${cidr}" is not a valid IPv4 CIDR range`);
  const [address, prefixStr] = cidr.split("/");
  const prefix = Number(prefixStr);
  if (prefix > 32 || address.split(".").some((octet) => Number(octet) > 255)) throw new Error(`"${cidr}" is not a valid IPv4 CIDR range`);
  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
  const first = (toUint32(address) & mask) >>> 0;
  return { first, last: (first | (~mask >>> 0)) >>> 0, prefix };
}

/** Whether a string is a well-formed IPv4 CIDR range (octets and prefix in range). */
export function isValidCidr(cidr: string): boolean {
  try {
    rangeOf(cidr);
    return true;
  } catch {
    return false;
  }
}

/** Whether every address of `inner` lies inside `outer`. Throws on a
 * malformed range, for the same reason `isIpWithinCidr` does. */
export function isCidrWithin(inner: string, outer: string): boolean {
  const a = rangeOf(inner);
  const b = rangeOf(outer);
  return a.first >= b.first && a.last <= b.last;
}

/** How many addresses a range covers. */
export function cidrSize(cidr: string): number {
  const { first, last } = rangeOf(cidr);
  return last - first + 1;
}

/** The addresses a host could have in a range: everything except the
 * network and broadcast addresses (which a /31 and /32 do not have). */
export function hostAddressesOf(cidr: string): string[] {
  const { first, last, prefix } = rangeOf(cidr);
  const from = prefix >= 31 ? first : first + 1;
  const to = prefix >= 31 ? last : last - 1;
  const hosts: string[] = [];
  for (let value = from; value <= to; value++) hosts.push(fromUint32(value));
  return hosts;
}

/** The ports a liveness check knocks on. A host that accepts *or
 * refuses* a connection on any of them is there; this is what an
 * unprivileged `nmap -sn` does, with TRACE's management ports added. */
export const LIVENESS_PORTS = [22, 80, 443, 8006] as const;

export interface LocalInterfaceInfo {
  name: string;
  address: string;
  family: "IPv4" | "IPv6";
  mac: string;
  internal: boolean;
  cidr: string | null;
}

export interface ArpNeighbor {
  ip: string;
  mac: string;
  interface?: string;
}

/**
 * Discovery against only this machine's own local network stack — no
 * device mutation happens here (see proxmox-discovery.service.ts for
 * the part that writes InfraDevice rows). PRODUCT_SPEC.md section 6:
 * "Discovery must operate only against networks I have explicitly
 * authorized" — the inputs this service touches (ping targets, nmap
 * subnets) always come from the operator's own request, never a list
 * TRACE invents. Every external command runs via execFile with a fixed
 * argument array — never a shell string — so none of this is
 * vulnerable to shell injection even though the IP/CIDR is also
 * validated before use.
 */
@Injectable()
export class NetworkDiscoveryService {
  listLocalInterfaces(): LocalInterfaceInfo[] {
    const interfaces = networkInterfaces();
    const result: LocalInterfaceInfo[] = [];
    for (const [name, addresses] of Object.entries(interfaces)) {
      for (const addr of addresses ?? []) {
        result.push({
          name,
          address: addr.address,
          family: addr.family,
          mac: addr.mac,
          internal: addr.internal,
          cidr: addr.cidr,
        });
      }
    }
    return result;
  }

  /** Parses `route -n get default` (macOS/BSD) for the current default
   * gateway — the strongest available signal for "this is probably the
   * router," though never asserted as fact (see
   * `discovery-scan.service.ts`, which only ever labels it a
   * *candidate*). Returns undefined rather than throwing if there is no
   * default route (e.g. offline). */
  async getDefaultGateway(): Promise<string | undefined> {
    try {
      const { stdout } = await execFileAsync("route", ["-n", "get", "default"]);
      const match = /gateway:\s*([\d.]+)/.exec(stdout);
      if (match) return match[1];
    } catch {
      // not macOS/BSD (or no such tool, as in a container) — try the kernel's table
    }
    return this.linuxDefaultGateway();
  }

  /** Linux keeps the routing table in /proc/net/route: the default
   * route is the row whose destination is all zeroes, its gateway a
   * little-endian hex word. Undefined anywhere that file does not exist. */
  private async linuxDefaultGateway(): Promise<string | undefined> {
    try {
      const table = await readFile("/proc/net/route", "utf8");
      for (const line of table.split("\n").slice(1)) {
        const [, destination, gateway, flags] = line.trim().split(/\s+/);
        if (destination !== "00000000" || !gateway || !/^[0-9A-Fa-f]{8}$/.test(gateway)) continue;
        if ((Number.parseInt(flags ?? "0", 16) & 0x2) === 0) continue; // not a gateway route
        const word = Number.parseInt(gateway, 16);
        return [word & 0xff, (word >>> 8) & 0xff, (word >>> 16) & 0xff, word >>> 24].join(".");
      }
    } catch {
      // no /proc — not Linux
    }
    return undefined;
  }

  /** Parses `arp -a` (macOS/BSD format: "host (ip) at mac on iface ..."). */
  async listArpNeighbors(): Promise<ArpNeighbor[]> {
    let stdout: string;
    try {
      ({ stdout } = await execFileAsync("arp", ["-a"]));
    } catch {
      // No `arp` tool (a slim container image, most current Linux
      // installs): the kernel's own table says the same thing.
      return this.linuxArpNeighbors();
    }
    const neighbors: ArpNeighbor[] = [];
    const lineRegex = /\(([\d.]+)\) at ([0-9a-fA-F:]+)(?:\s+on\s+(\S+))?/;
    for (const line of stdout.split("\n")) {
      const match = lineRegex.exec(line);
      if (match) {
        neighbors.push({ ip: match[1], mac: match[2], interface: match[3] });
      }
    }
    return neighbors;
  }

  /** /proc/net/arp: "IP address, HW type, Flags, HW address, Mask,
   * Device". Incomplete entries (flags 0x0, an all-zero address) are
   * hosts that did not answer, so they are left out. Empty — never an
   * error — where the file does not exist: across a NAT (a bridged
   * container) there are simply no neighbours to see. */
  private async linuxArpNeighbors(): Promise<ArpNeighbor[]> {
    try {
      const table = await readFile("/proc/net/arp", "utf8");
      const neighbors: ArpNeighbor[] = [];
      for (const line of table.split("\n").slice(1)) {
        const [ip, , flags, mac, , device] = line.trim().split(/\s+/);
        if (!ip || !mac || !IPV4_PATTERN.test(ip) || flags === "0x0" || /^(00:){5}00$/.test(mac)) continue;
        neighbors.push({ ip, mac, interface: device });
      }
      return neighbors;
    } catch {
      return [];
    }
  }

  /** One ICMP echo, ≤2s. Returns false on any non-zero exit (timeout,
   * host unreachable, unknown host) rather than throwing — "unreachable"
   * is a normal, expected result here, not an error condition. */
  async checkReachability(ip: string): Promise<boolean> {
    this.assertIPv4(ip);
    // The same flag means different things: `-t 2` is a two-second
    // timeout on macOS/BSD and a TTL of two hops on Linux.
    const wait = process.platform === "linux" ? ["-W", "2"] : ["-t", "2"];
    try {
      await execFileAsync("ping", ["-c", "1", ...wait, ip]);
      return true;
    } catch (error) {
      // No `ping` at all (a slim container image): ask the same
      // question over TCP instead of reporting a host as down.
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return this.isAliveOverTcp(ip);
      return false;
    }
  }

  /** Whether anything is at this address, judged without privileges or
   * external tools: a host that accepts or actively refuses a TCP
   * connection on one of a few common ports exists. Silence on all of
   * them is reported as not there — a host that drops everything is
   * indistinguishable from an empty address this way. */
  async isAliveOverTcp(ip: string, timeoutMs = 700): Promise<boolean> {
    this.assertIPv4(ip);
    const answers = await Promise.all(LIVENESS_PORTS.map((port) => this.knock(ip, port, timeoutMs)));
    return answers.some(Boolean);
  }

  /** Every address in the range that answers `isAliveOverTcp`. Bounded
   * in parallel so a sweep is a trickle, not a burst. The portable
   * stand-in for the nmap ping sweep where nmap is not installed. */
  async tcpSweep(cidr: string, concurrency = 48): Promise<string[]> {
    this.assertCIDR(cidr);
    const queue = hostAddressesOf(cidr);
    const alive: string[] = [];
    const worker = async () => {
      for (let ip = queue.shift(); ip; ip = queue.shift()) {
        if (await this.isAliveOverTcp(ip)) alive.push(ip);
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, queue.length) }, worker));
    return alive.sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  }

  /** True when something answered on this port — by accepting the
   * connection or by refusing it. Nothing is sent or read. */
  private knock(ip: string, port: number, timeoutMs: number): Promise<boolean> {
    return new Promise((resolve) => {
      const socket = createConnection({ host: ip, port, timeout: timeoutMs });
      const finish = (answered: boolean) => {
        socket.removeAllListeners();
        socket.on("error", () => undefined);
        socket.destroy();
        resolve(answered);
      };
      socket.once("connect", () => finish(true));
      socket.once("timeout", () => finish(false));
      socket.once("error", (error: NodeJS.ErrnoException) => finish(error.code === "ECONNREFUSED"));
    });
  }

  /** Ping-sweep only (`-sn`) — never a port scan. Requires nmap to
   * already be installed; this never attempts to install it. */
  async runNmapPingSweep(cidr: string): Promise<string[]> {
    this.assertCIDR(cidr);
    try {
      await execFileAsync("which", ["nmap"]);
    } catch {
      throw new BadRequestException("nmap is not installed on this machine — install it (e.g. `brew install nmap`) to use this optional discovery method.");
    }
    const { stdout } = await execFileAsync("nmap", ["-sn", cidr], { timeout: 60_000 });
    const hosts: string[] = [];
    const hostRegex = /Nmap scan report for (?:\S+ \()?([\d.]+)\)?/;
    for (const line of stdout.split("\n")) {
      const match = hostRegex.exec(line);
      if (match) hosts.push(match[1]);
    }
    return hosts;
  }

  /** A bare TCP connect attempt — no banner read, no protocol handshake.
   * This is deliberately the *only* thing it tells you ("something
   * accepted a TCP connection on this port"), never "this device speaks
   * protocol X": onboarding (discovery-scan.service.ts
   * `probeManagementPorts`) treats an open port as a hint toward a
   * connector to try, never as a confirmed capability — that only ever
   * comes from a real credentialed connector call succeeding (see
   * device-polling.service.ts). SNMP is deliberately not probed this
   * way: it's UDP, so a TCP connect result would be meaningless. */
  async probeTcpPort(ip: string, port: number, timeoutMs = 800): Promise<boolean> {
    this.assertIPv4(ip);
    return new Promise((resolve) => {
      const socket = createConnection({ host: ip, port, timeout: timeoutMs });
      const finish = (open: boolean) => {
        socket.removeAllListeners();
        socket.destroy();
        resolve(open);
      };
      socket.once("connect", () => finish(true));
      socket.once("timeout", () => finish(false));
      socket.once("error", () => finish(false));
    });
  }

  private assertIPv4(ip: string): void {
    if (!IPV4_PATTERN.test(ip)) {
      throw new BadRequestException(`"${ip}" is not a valid IPv4 address`);
    }
  }

  private assertCIDR(cidr: string): void {
    if (!isValidCidr(cidr)) {
      throw new BadRequestException(`"${cidr}" is not a valid IPv4 CIDR range (e.g. 192.168.1.0/24)`);
    }
  }
}
