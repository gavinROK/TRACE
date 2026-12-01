import { Injectable } from "@nestjs/common";
import { InfraManagementProtocol, InfraMetricKind } from "@prisma/client";
import * as https from "node:https";
import type {
  ActionResult,
  ConnectorCapability,
  ConnectorTarget,
  DiscoveredAsset,
  HealthResult,
  InfraConnector,
  MetricReading,
} from "../connector.types";
import { ConnectorError } from "../connector.types";

interface ProxmoxCredentialPayload {
  /** API token auth (recommended for anything beyond first testing — an
   * API token can be revoked on its own, independent of the account's
   * login password). e.g. tokenUser "root@pam". */
  tokenUser?: string;
  tokenId?: string;
  tokenSecret?: string;
  /** Password auth — exchanged for a short-lived ticket on every call
   * (PRODUCT_SPEC.md section 7: "allow a deliberate, clearly warned...
   * exception," here for using the account password directly instead of
   * a scoped API token — fine to get started, worth replacing with a
   * token for anything long-running). e.g. username "root@pam". */
  username?: string;
  password?: string;
  port?: number;
  /** Proxmox's web UI serves a self-signed cert by default. Set this
   * true only once the host presents a certificate TRACE actually
   * trusts (its own CA, or a replaced cert) — defaulting it false
   * (verify) rather than true (skip verification) means a homelab's
   * untouched self-signed install fails closed until the operator
   * explicitly accepts the risk, instead of silently trusting any TLS
   * endpoint that happens to answer on the configured port. */
  allowSelfSigned?: boolean;
}

interface ProxmoxTicket {
  ticket: string;
  CSRFPreventionToken: string;
}

interface ProxmoxNodeStatus {
  uptime: number;
  cpu: number;
  memory: { used: number; total: number };
  rootfs: { used: number; total: number };
}

const SUPPORTED_ACTIONS = new Set(["start", "stop", "shutdown", "reboot"]);

/** How many guests' details are read at once during discovery. */
const GUEST_DETAIL_CONCURRENCY = 4;

interface ProxmoxGuestSummary {
  vmid: number;
  name?: string;
  status: string;
}

export interface GuestNetworkConfig {
  macAddresses: string[];
  /** IPv4 addresses the configuration sets statically (a container's `ip=`, cloud-init's `ipconfig`). */
  addresses: string[];
  guestAgent: boolean;
}

const MAC = /(?:^|[=,])([0-9a-f]{2}(?::[0-9a-f]{2}){5})(?=,|$)/i;
const STATIC_IPV4 = /(?:^|,)ip=(\d{1,3}(?:\.\d{1,3}){3})(?:\/\d{1,2})?(?=,|$)/;

/** Reads the network part of a guest's configuration as Proxmox returns it:
 *   qemu  net0: "virtio=BC:24:11:6F:1A:2B,bridge=vmbr0,firewall=1"   ipconfig0: "ip=192.168.0.60/24,gw=192.168.0.1"
 *   lxc   net0: "name=eth0,bridge=vmbr0,hwaddr=BC:24:11:0A:0B:0C,ip=192.168.0.53/24,type=veth"   (or ip=dhcp) */
export function parseGuestNetworkConfig(config: Record<string, unknown> | null | undefined): GuestNetworkConfig {
  const macAddresses = new Set<string>();
  const addresses = new Set<string>();
  for (const [key, value] of Object.entries(config ?? {})) {
    if (typeof value !== "string") continue;
    if (/^net\d+$/.test(key)) {
      const mac = MAC.exec(value)?.[1];
      if (mac) macAddresses.add(mac.toUpperCase());
    }
    if (/^(net|ipconfig)\d+$/.test(key)) {
      const address = STATIC_IPV4.exec(value)?.[1];
      if (address && isUsableAddress(address)) addresses.add(address);
    }
  }
  const agent = config?.agent;
  const guestAgent = agent === 1 || agent === "1" || (typeof agent === "string" && /(?:^|,)(?:enabled=)?1(?:,|$)/.test(agent));
  return { macAddresses: [...macAddresses], addresses: [...addresses], guestAgent };
}

/** The IPv4 addresses a running guest reports, from either shape Proxmox returns:
 *   lxc    [{ name: "eth0", hwaddr, inet: "192.168.0.53/24" }]
 *   agent  { result: [{ name: "ens18", "ip-addresses": [{ "ip-address": "192.168.0.60", "ip-address-type": "ipv4" }] }] }
 * Interfaces a guest makes for its own containers and tunnels are left out: they are not where the guest is reached. */
export function parseGuestInterfaces(payload: unknown): string[] {
  const list = Array.isArray(payload) ? payload : payload && typeof payload === "object" && Array.isArray((payload as { result?: unknown }).result) ? (payload as { result: unknown[] }).result : [];
  const addresses = new Set<string>();
  for (const entry of list.slice(0, 64)) {
    if (!entry || typeof entry !== "object") continue;
    const { name, inet, "ip-addresses": reported } = entry as { name?: unknown; inet?: unknown; "ip-addresses"?: unknown };
    if (typeof name === "string" && /^(lo|docker|br-|veth|virbr|cni|flannel|cali|tun|tap|wg|tailscale|zt|kube)/i.test(name)) continue;
    const candidates: unknown[] = [];
    if (typeof inet === "string") candidates.push(inet.split("/")[0]);
    if (Array.isArray(reported)) for (const item of reported.slice(0, 16)) if (item && typeof item === "object" && (item as { "ip-address-type"?: unknown })["ip-address-type"] === "ipv4") candidates.push((item as { "ip-address"?: unknown })["ip-address"]);
    for (const candidate of candidates) if (typeof candidate === "string" && isUsableAddress(candidate)) addresses.add(candidate);
  }
  return [...addresses];
}

function isUsableAddress(address: string): boolean {
  const parts = address.split(".").map(Number);
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return false;
  // Not loopback, not link-local, not unspecified, not multicast or broadcast.
  return !(parts[0] === 127 || parts[0] === 0 || (parts[0] === 169 && parts[1] === 254) || parts[0] >= 224);
}

@Injectable()
export class ProxmoxConnector implements InfraConnector {
  readonly protocol = InfraManagementProtocol.PROXMOX_API;

  getCapabilities(): ConnectorCapability[] {
    return ["discover", "getHealth", "getMetrics", "performAction"];
  }

  async getHealth(target: ConnectorTarget): Promise<HealthResult> {
    try {
      const node = await this.requireNode(target);
      await this.request<ProxmoxNodeStatus>(target, `/nodes/${node}/status`);
      return { onlineState: "ONLINE", checkedAt: new Date() };
    } catch (error) {
      return {
        onlineState: "OFFLINE",
        checkedAt: new Date(),
        detail: error instanceof Error ? error.message : "unreachable",
      };
    }
  }

  async getMetrics(target: ConnectorTarget): Promise<MetricReading[]> {
    const node = await this.requireNode(target);
    const status = await this.request<ProxmoxNodeStatus>(target, `/nodes/${node}/status`);
    const collectedAt = new Date();
    const readings: MetricReading[] = [
      { kind: InfraMetricKind.CPU_UTILIZATION, value: status.cpu * 100, unit: "percent", collectedAt },
      {
        kind: InfraMetricKind.MEMORY_UTILIZATION,
        value: (status.memory.used / status.memory.total) * 100,
        unit: "percent",
        collectedAt,
      },
      { kind: InfraMetricKind.MEMORY_USED_BYTES, value: status.memory.used, unit: "bytes", collectedAt },
      { kind: InfraMetricKind.MEMORY_TOTAL_BYTES, value: status.memory.total, unit: "bytes", collectedAt },
      { kind: InfraMetricKind.UPTIME_SECONDS, value: status.uptime, unit: "seconds", collectedAt },
    ];
    if (status.rootfs?.total) {
      readings.push({
        kind: InfraMetricKind.DISK_UTILIZATION,
        label: "/",
        value: (status.rootfs.used / status.rootfs.total) * 100,
        unit: "percent",
        collectedAt,
      });
      readings.push({ kind: InfraMetricKind.DISK_USED_BYTES, label: "/", value: status.rootfs.used, unit: "bytes", collectedAt });
      readings.push({ kind: InfraMetricKind.DISK_TOTAL_BYTES, label: "/", value: status.rootfs.total, unit: "bytes", collectedAt });
    }
    return readings;
  }

  /**
   * Enumerates every node, plus every VM and container on each node —
   * and, for each guest, what the hypervisor knows about its network
   * interfaces: the hardware addresses its configuration assigns, any
   * address set there, and (for a running guest) the addresses the
   * guest reports. Those are what let TRACE recognize the same machine
   * when it sees it on the network, instead of listing it twice.
   *
   * Only reads. The per-guest detail is best effort: a token that may
   * list guests but not read their configuration still gets the list.
   */
  async discover(target: ConnectorTarget): Promise<DiscoveredAsset[]> {
    const nodes = await this.request<Array<{ node: string }>>(target, "/nodes");
    const assets: DiscoveredAsset[] = [];
    for (const { node } of nodes) {
      assets.push({ name: node, host: target.host, category: "PHYSICAL_SERVER", metadata: { node } });
      const [qemu, lxc] = await Promise.all([
        this.request<ProxmoxGuestSummary[]>(target, `/nodes/${node}/qemu`),
        this.request<ProxmoxGuestSummary[]>(target, `/nodes/${node}/lxc`),
      ]);
      const guests = [...qemu.map((guest) => ({ ...guest, type: "qemu" as const })), ...lxc.map((guest) => ({ ...guest, type: "lxc" as const }))];
      for (let index = 0; index < guests.length; index += GUEST_DETAIL_CONCURRENCY) {
        const batch = guests.slice(index, index + GUEST_DETAIL_CONCURRENCY);
        const networks = await Promise.all(batch.map((guest) => this.guestNetwork(target, node, guest.type, guest.vmid, guest.status === "running")));
        batch.forEach((guest, at) =>
          assets.push({
            // A guest nobody named is still a guest.
            name: guest.name || `${guest.type === "qemu" ? "vm" : "ct"}-${guest.vmid}`,
            host: target.host,
            category: guest.type === "qemu" ? "VIRTUAL_MACHINE" : "CONTAINER",
            metadata: { node, vmid: guest.vmid, status: guest.status, parentHost: node },
            ...networks[at],
          }),
        );
      }
    }
    return assets;
  }

  private async guestNetwork(target: ConnectorTarget, node: string, type: "qemu" | "lxc", vmid: number, running: boolean): Promise<Pick<DiscoveredAsset, "macAddresses" | "configuredAddresses" | "reportedAddresses">> {
    const base = `/nodes/${encodeURIComponent(node)}/${type}/${Number(vmid)}`;
    let configured: GuestNetworkConfig = { macAddresses: [], addresses: [], guestAgent: false };
    try {
      configured = parseGuestNetworkConfig(await this.request<Record<string, unknown>>(target, `${base}/config`));
    } catch {
      // Not permitted to read this guest's configuration, or it went away: it is still listed, without its addresses.
    }
    let reported: string[] = [];
    // The guest agent is asked only where the configuration says there is one: asking a guest without one waits for a timeout.
    if (running && (type === "lxc" || configured.guestAgent)) {
      try {
        reported = parseGuestInterfaces(await this.request<unknown>(target, type === "lxc" ? `${base}/interfaces` : `${base}/agent/network-get-interfaces`));
      } catch {
        // No agent answering, an older Proxmox, or no permission: what it reports simply stays unknown.
      }
    }
    const result: Pick<DiscoveredAsset, "macAddresses" | "configuredAddresses" | "reportedAddresses"> = {};
    if (configured.macAddresses.length > 0) result.macAddresses = configured.macAddresses;
    if (configured.addresses.length > 0) result.configuredAddresses = configured.addresses;
    if (reported.length > 0) result.reportedAddresses = reported;
    return result;
  }

  /** start/stop/shutdown/reboot a VM or container identified by
   * target.metadata.{node,vmid,guestType}. */
  async performAction(target: ConnectorTarget, action: string): Promise<ActionResult> {
    if (!SUPPORTED_ACTIONS.has(action)) {
      return { success: false, detail: `Unsupported action "${action}". Supported: ${[...SUPPORTED_ACTIONS].join(", ")}` };
    }
    const vmid = target.metadata?.vmid;
    const guestType = target.metadata?.guestType === "lxc" ? "lxc" : "qemu";
    if (!vmid) {
      return { success: false, detail: "Target has no vmid — performAction only applies to a VM/container, not a node." };
    }
    try {
      const node = await this.requireNode(target);
      await this.request(target, `/nodes/${node}/${guestType}/${vmid}/status/${action}`, "POST");
      return { success: true, detail: `${action} issued for ${guestType} ${vmid} on ${node}` };
    } catch (error) {
      return { success: false, detail: error instanceof Error ? error.message : "request failed" };
    }
  }

  /** Most homelab enrollments never set `metadata.node` explicitly —
   * it's only populated today for guests created via
   * proxmox-discovery.service.ts, not for the hypervisor device itself
   * (confirmed live: a manually-enrolled Proxmox host's getHealth call
   * threw here every time until this fallback was added). For the
   * common single-node case, asking Proxmox's own `/nodes` list and
   * using its one entry is unambiguous; a real cluster (more than one
   * node) still requires `metadata.node` to be set explicitly, since
   * guessing which node a device means would be exactly the kind of
   * invented fact the product spec forbids. */
  private async requireNode(target: ConnectorTarget): Promise<string> {
    const node = target.metadata?.node;
    if (typeof node === "string" && node.length > 0) {
      return node;
    }
    const nodes = await this.request<Array<{ node: string }>>(target, "/nodes");
    if (nodes.length === 1) {
      return nodes[0].node;
    }
    throw new ConnectorError(
      nodes.length === 0
        ? `Device ${target.deviceId}: Proxmox reported no nodes`
        : `Device ${target.deviceId} has ${nodes.length} Proxmox nodes — set metadata.node to disambiguate which one this device means`,
    );
  }

  private async request<T>(target: ConnectorTarget, path: string, method: "GET" | "POST" = "GET"): Promise<T> {
    const credential = target.credential?.payload as ProxmoxCredentialPayload | undefined;
    if (!credential) {
      throw new ConnectorError(`No Proxmox credential attached to device ${target.deviceId}`);
    }
    const port = credential.port ?? 8006;
    const rejectUnauthorized = !credential.allowSelfSigned;

    const headers: Record<string, string> = {};
    if (credential.tokenUser && credential.tokenId && credential.tokenSecret) {
      headers.Authorization = `PVEAPIToken=${credential.tokenUser}!${credential.tokenId}=${credential.tokenSecret}`;
    } else if (credential.username && credential.password) {
      const ticket = await this.obtainTicket(target.host, port, credential.username, credential.password, rejectUnauthorized);
      headers.Cookie = `PVEAuthCookie=${ticket.ticket}`;
      if (method !== "GET") headers["CSRFPreventionToken"] = ticket.CSRFPreventionToken;
    } else {
      throw new ConnectorError(
        `Device ${target.deviceId}'s Proxmox credential has neither an API token (tokenUser/tokenId/tokenSecret) nor a username/password`,
      );
    }

    const body = await this.rawRequest(target.host, port, `/api2/json${path}`, method, headers, rejectUnauthorized);
    try {
      const parsed = JSON.parse(body) as { data: T };
      return parsed.data;
    } catch (error) {
      throw new ConnectorError(`Proxmox API ${path} returned non-JSON response`, error);
    }
  }

  /** Exchanges a username/password for a short-lived (~2h) session
   * ticket. Called fresh on every request rather than cached — simpler
   * than tracking expiry across a stateless connector, and an
   * acceptable extra round-trip at homelab scale. */
  private async obtainTicket(
    host: string,
    port: number,
    username: string,
    password: string,
    rejectUnauthorized: boolean,
  ): Promise<ProxmoxTicket> {
    const formBody = new URLSearchParams({ username, password }).toString();
    const body = await this.rawRequest(
      host,
      port,
      "/api2/json/access/ticket",
      "POST",
      { "Content-Type": "application/x-www-form-urlencoded", "Content-Length": String(Buffer.byteLength(formBody)) },
      rejectUnauthorized,
      formBody,
    );
    try {
      const parsed = JSON.parse(body) as { data: ProxmoxTicket };
      if (!parsed.data?.ticket) throw new Error("response had no ticket");
      return parsed.data;
    } catch (error) {
      throw new ConnectorError(`Proxmox login failed for ${username}@${host}:${port}`, error);
    }
  }

  private rawRequest(
    host: string,
    port: number,
    path: string,
    method: "GET" | "POST",
    headers: Record<string, string>,
    rejectUnauthorized: boolean,
    requestBody?: string,
  ): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      const req = https.request(
        { host, port, path, method, rejectUnauthorized, headers, timeout: 10_000 },
        (res) => {
          let data = "";
          res.on("data", (chunk) => (data += chunk));
          res.on("end", () => {
            if (res.statusCode && res.statusCode >= 400) {
              reject(new ConnectorError(`Proxmox API ${method} ${path} returned HTTP ${res.statusCode}: ${data}`));
            } else {
              resolve(data);
            }
          });
        },
      );
      req.on("timeout", () => req.destroy(new ConnectorError(`Proxmox API ${method} ${path} timed out`)));
      req.on("error", (err) => reject(new ConnectorError(`Proxmox API request failed: ${err.message}`, err)));
      if (requestBody) req.write(requestBody);
      req.end();
    });
  }
}
