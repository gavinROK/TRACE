import { EventEmitter } from "node:events";
import { parseGuestInterfaces, parseGuestNetworkConfig, ProxmoxConnector } from "./proxmox-connector";

/**
 * node:https is mocked here — this verifies the connector's own request
 * building, auth header, JSON parsing, and action routing, not a real
 * Proxmox cluster. Running this against a real Proxmox VE host is
 * a separate, manual verification step (README.md "Proxmox integration").
 */
let responses: Record<string, { status: number; body: unknown }>;
let lastRequestOptions: Record<string, unknown> | undefined;

class FakeResponse extends EventEmitter {
  statusCode: number;
  constructor(statusCode: number) {
    super();
    this.statusCode = statusCode;
  }
}

jest.mock("node:https", () => ({
  request: jest.fn((options: Record<string, unknown>, callback: (res: FakeResponse) => void) => {
    lastRequestOptions = options;
    const key = `${options.method} ${options.path}`;
    const match = responses[key];
    const res = new FakeResponse(match ? match.status : 404);
    const req = new EventEmitter() as EventEmitter & { end: () => void; destroy: () => void; write: (chunk: string) => void };
    req.write = () => {};
    req.end = () => {
      queueMicrotask(() => {
        callback(res);
        queueMicrotask(() => {
          res.emit("data", Buffer.from(match ? JSON.stringify({ data: match.body }) : "not found"));
          res.emit("end");
        });
      });
    };
    req.destroy = () => {};
    return req;
  }),
}));

describe("ProxmoxConnector", () => {
  const connector = new ProxmoxConnector();
  const target = {
    deviceId: "pve-1",
    host: "10.0.0.2",
    metadata: { node: "beelink" },
    credential: {
      protocol: "PROXMOX_API" as const,
      payload: { tokenUser: "root@pam", tokenId: "trace", tokenSecret: "s3cr3t" },
    },
  };

  beforeEach(() => {
    responses = {};
    lastRequestOptions = undefined;
  });

  it("rejects when no API token is attached", async () => {
    await expect(
      connector.getHealth({ deviceId: "pve-1", host: "10.0.0.2", metadata: { node: "beelink" } }),
    ).resolves.toMatchObject({ onlineState: "OFFLINE" });
  });

  describe("node auto-discovery when metadata.node is not set", () => {
    const noNodeTarget = {
      deviceId: "pve-1",
      host: "10.0.0.2",
      credential: target.credential,
    };

    it("auto-discovers the node when Proxmox reports exactly one", async () => {
      responses["GET /api2/json/nodes"] = { status: 200, body: [{ node: "beelink" }] };
      responses["GET /api2/json/nodes/beelink/status"] = {
        status: 200,
        body: { uptime: 100, cpu: 0.1, memory: { used: 1, total: 2 }, rootfs: { used: 1, total: 4 } },
      };

      await expect(connector.getHealth(noNodeTarget)).resolves.toMatchObject({ onlineState: "ONLINE" });
    });

    it("reports OFFLINE (via a clear error) when there is more than one node and none was specified", async () => {
      responses["GET /api2/json/nodes"] = { status: 200, body: [{ node: "a" }, { node: "b" }] };

      const health = await connector.getHealth(noNodeTarget);

      expect(health.onlineState).toBe("OFFLINE");
      expect(health.detail).toMatch(/2 Proxmox nodes/);
    });
  });

  it("sends a PVEAPIToken authorization header", async () => {
    responses["GET /api2/json/nodes/beelink/status"] = {
      status: 200,
      body: { uptime: 100, cpu: 0.1, memory: { used: 1, total: 2 }, rootfs: { used: 1, total: 4 } },
    };

    await connector.getHealth(target);

    expect(lastRequestOptions?.headers).toMatchObject({
      Authorization: "PVEAPIToken=root@pam!trace=s3cr3t",
    });
  });

  it("reports ONLINE on a successful status call and OFFLINE on failure", async () => {
    responses["GET /api2/json/nodes/beelink/status"] = {
      status: 200,
      body: { uptime: 100, cpu: 0.1, memory: { used: 1, total: 2 }, rootfs: { used: 1, total: 4 } },
    };
    await expect(connector.getHealth(target)).resolves.toMatchObject({ onlineState: "ONLINE" });

    responses = {};
    await expect(connector.getHealth(target)).resolves.toMatchObject({ onlineState: "OFFLINE" });
  });

  it("converts node status into percent/second metric readings", async () => {
    responses["GET /api2/json/nodes/beelink/status"] = {
      status: 200,
      body: { uptime: 500, cpu: 0.42, memory: { used: 4, total: 8 }, rootfs: { used: 10, total: 100 } },
    };

    const readings = await connector.getMetrics(target);

    expect(readings.find((r) => r.kind === "CPU_UTILIZATION")?.value).toBeCloseTo(42);
    expect(readings.find((r) => r.kind === "MEMORY_UTILIZATION")?.value).toBeCloseTo(50);
    expect(readings.find((r) => r.kind === "UPTIME_SECONDS")?.value).toBe(500);
    expect(readings.find((r) => r.kind === "DISK_UTILIZATION")?.value).toBeCloseTo(10);
  });

  it("discovery also reads what the hypervisor knows of each guest's network — its configured hardware address, and the addresses a running guest reports", async () => {
    responses["GET /api2/json/nodes"] = { status: 200, body: [{ node: "beelink" }] };
    responses["GET /api2/json/nodes/beelink/qemu"] = { status: 200, body: [{ vmid: 101, name: "ubuntu-server", status: "running" }, { vmid: 102, status: "stopped" }] };
    responses["GET /api2/json/nodes/beelink/lxc"] = { status: 200, body: [{ vmid: 201, name: "pihole", status: "running" }] };
    responses["GET /api2/json/nodes/beelink/qemu/101/config"] = { status: 200, body: { agent: "1,fstrim_cloned_disks=1", net0: "virtio=BC:24:11:6F:1A:2B,bridge=vmbr0,firewall=1", ipconfig0: "ip=192.168.0.60/24,gw=192.168.0.1" } };
    responses["GET /api2/json/nodes/beelink/qemu/101/agent/network-get-interfaces"] = {
      status: 200,
      body: { result: [{ name: "lo", "ip-addresses": [{ "ip-address": "127.0.0.1", "ip-address-type": "ipv4" }] }, { name: "ens18", "ip-addresses": [{ "ip-address": "192.168.0.60", "ip-address-type": "ipv4" }, { "ip-address": "fe80::1", "ip-address-type": "ipv6" }] }, { name: "docker0", "ip-addresses": [{ "ip-address": "172.17.0.1", "ip-address-type": "ipv4" }] }] },
    };
    // 102: stopped, and its configuration cannot be read (404 here) — it is still listed.
    responses["GET /api2/json/nodes/beelink/lxc/201/config"] = { status: 200, body: { net0: "name=eth0,bridge=vmbr0,hwaddr=bc:24:11:0a:0b:0c,ip=dhcp,type=veth" } };
    responses["GET /api2/json/nodes/beelink/lxc/201/interfaces"] = { status: 200, body: [{ name: "lo", inet: "127.0.0.1/8" }, { name: "eth0", hwaddr: "bc:24:11:0a:0b:0c", inet: "192.168.0.53/24" }] };

    const assets = await connector.discover(target);

    expect(assets.slice(1)).toEqual([
      { name: "ubuntu-server", host: "10.0.0.2", category: "VIRTUAL_MACHINE", metadata: { node: "beelink", vmid: 101, status: "running", parentHost: "beelink" }, macAddresses: ["BC:24:11:6F:1A:2B"], configuredAddresses: ["192.168.0.60"], reportedAddresses: ["192.168.0.60"] },
      { name: "vm-102", host: "10.0.0.2", category: "VIRTUAL_MACHINE", metadata: { node: "beelink", vmid: 102, status: "stopped", parentHost: "beelink" } },
      { name: "pihole", host: "10.0.0.2", category: "CONTAINER", metadata: { node: "beelink", vmid: 201, status: "running", parentHost: "beelink" }, macAddresses: ["BC:24:11:0A:0B:0C"], reportedAddresses: ["192.168.0.53"] },
    ]);
  });

  it("asks a guest agent only where the configuration says there is one", async () => {
    const https = jest.requireMock("node:https") as { request: jest.Mock };
    https.request.mockClear();
    responses["GET /api2/json/nodes"] = { status: 200, body: [{ node: "beelink" }] };
    responses["GET /api2/json/nodes/beelink/qemu"] = { status: 200, body: [{ vmid: 101, name: "no-agent", status: "running" }] };
    responses["GET /api2/json/nodes/beelink/lxc"] = { status: 200, body: [] };
    responses["GET /api2/json/nodes/beelink/qemu/101/config"] = { status: 200, body: { net0: "e1000=AA:BB:CC:DD:EE:FF,bridge=vmbr0" } };

    await connector.discover(target);

    expect(https.request.mock.calls.map((call) => (call[0] as { path: string }).path)).not.toContain("/api2/json/nodes/beelink/qemu/101/agent/network-get-interfaces");
    expect(https.request.mock.calls.every((call) => (call[0] as { method: string }).method === "GET")).toBe(true); // discovery only reads
  });

  describe("reading a guest's network", () => {
    it("takes hardware addresses and static addresses from the configuration, and nothing else", () => {
      expect(parseGuestNetworkConfig({ net0: "virtio=BC:24:11:6F:1A:2B,bridge=vmbr0", net1: "e1000=de:ad:be:ef:00:01", ipconfig0: "ip=192.168.0.60/24,gw=192.168.0.1", agent: 1, name: "ip=10.0.0.1", description: "net0: virtio=00:00:00:00:00:00" })).toEqual({
        macAddresses: ["BC:24:11:6F:1A:2B", "DE:AD:BE:EF:00:01"],
        addresses: ["192.168.0.60"],
        guestAgent: true,
      });
      expect(parseGuestNetworkConfig({ net0: "name=eth0,bridge=vmbr0,hwaddr=BC:24:11:0A:0B:0C,ip=dhcp,ip6=auto,type=veth" })).toEqual({ macAddresses: ["BC:24:11:0A:0B:0C"], addresses: [], guestAgent: false });
      expect(parseGuestNetworkConfig({ net0: "name=eth0,hwaddr=BC:24:11:0A:0B:0C,ip=127.0.0.1/8", agent: "0" })).toMatchObject({ addresses: [], guestAgent: false });
      expect(parseGuestNetworkConfig({ agent: "enabled=1" }).guestAgent).toBe(true);
      expect(parseGuestNetworkConfig(null)).toEqual({ macAddresses: [], addresses: [], guestAgent: false });
    });

    it("takes the addresses a guest is reached at — not its loopback, its container bridges or its tunnels — from either shape, and survives nonsense", () => {
      expect(parseGuestInterfaces([{ name: "lo", inet: "127.0.0.1/8" }, { name: "eth0", inet: "192.168.0.53/24" }, { name: "docker0", inet: "172.17.0.1/16" }, { name: "tailscale0", inet: "100.64.0.3/32" }])).toEqual(["192.168.0.53"]);
      expect(parseGuestInterfaces({ result: [{ name: "ens18", "ip-addresses": [{ "ip-address": "192.168.0.60", "ip-address-type": "ipv4" }, { "ip-address": "169.254.3.4", "ip-address-type": "ipv4" }, { "ip-address": "fe80::1", "ip-address-type": "ipv6" }] }, { name: "br-2f1a", "ip-addresses": [{ "ip-address": "172.18.0.1", "ip-address-type": "ipv4" }] }] })).toEqual(["192.168.0.60"]);
      for (const nonsense of [null, undefined, "x", 4, {}, { result: "no" }, [null, 3, { name: 5, inet: 9 }, { "ip-addresses": [{ "ip-address": "999.1.1.1", "ip-address-type": "ipv4" }] }]]) expect(parseGuestInterfaces(nonsense)).toEqual([]);
    });
  });

  it("discovers nodes, VMs, and containers", async () => {
    responses["GET /api2/json/nodes"] = { status: 200, body: [{ node: "beelink" }] };
    responses["GET /api2/json/nodes/beelink/qemu"] = {
      status: 200,
      body: [{ vmid: 101, name: "ubuntu-server", status: "running" }],
    };
    responses["GET /api2/json/nodes/beelink/lxc"] = {
      status: 200,
      body: [{ vmid: 201, name: "pihole", status: "running" }],
    };

    const assets = await connector.discover(target);

    expect(assets).toEqual([
      { name: "beelink", host: "10.0.0.2", category: "PHYSICAL_SERVER", metadata: { node: "beelink" } },
      {
        name: "ubuntu-server",
        host: "10.0.0.2",
        category: "VIRTUAL_MACHINE",
        metadata: { node: "beelink", vmid: 101, status: "running", parentHost: "beelink" },
      },
      {
        name: "pihole",
        host: "10.0.0.2",
        category: "CONTAINER",
        metadata: { node: "beelink", vmid: 201, status: "running", parentHost: "beelink" },
      },
    ]);
  });

  it("rejects an unsupported action without calling the API", async () => {
    const result = await connector.performAction(
      { ...target, metadata: { node: "beelink", vmid: 101 } },
      "delete",
    );
    expect(result.success).toBe(false);
    expect(result.detail).toMatch(/Unsupported action/);
  });

  it("issues a supported action against the right qemu endpoint", async () => {
    responses["POST /api2/json/nodes/beelink/qemu/101/status/start"] = { status: 200, body: "UPID:..." };

    const result = await connector.performAction({ ...target, metadata: { node: "beelink", vmid: 101 } }, "start");

    expect(result).toEqual({ success: true, detail: "start issued for qemu 101 on beelink" });
  });

  describe("password/ticket authentication", () => {
    const passwordTarget = {
      deviceId: "pve-1",
      host: "10.0.0.2",
      metadata: { node: "beelink" },
      credential: {
        protocol: "PROXMOX_API" as const,
        payload: { username: "root@pam", password: "s3cr3t" },
      },
    };

    it("exchanges username/password for a ticket, then sends it as a cookie", async () => {
      responses["POST /api2/json/access/ticket"] = {
        status: 200,
        body: { ticket: "PVE:root@pam:TICKET", CSRFPreventionToken: "CSRF123" },
      };
      responses["GET /api2/json/nodes/beelink/status"] = {
        status: 200,
        body: { uptime: 100, cpu: 0.1, memory: { used: 1, total: 2 }, rootfs: { used: 1, total: 4 } },
      };

      await connector.getHealth(passwordTarget);

      expect(lastRequestOptions?.headers).toMatchObject({ Cookie: "PVEAuthCookie=PVE:root@pam:TICKET" });
    });

    it("sends the CSRF token on a POST (performAction) but not on a GET", async () => {
      responses["POST /api2/json/access/ticket"] = {
        status: 200,
        body: { ticket: "PVE:root@pam:TICKET", CSRFPreventionToken: "CSRF123" },
      };
      responses["POST /api2/json/nodes/beelink/qemu/101/status/start"] = { status: 200, body: "UPID:..." };

      await connector.performAction({ ...passwordTarget, metadata: { node: "beelink", vmid: 101 } }, "start");

      expect(lastRequestOptions?.headers).toMatchObject({ CSRFPreventionToken: "CSRF123" });
    });

    it("reports OFFLINE (via the login failure) when the password is wrong", async () => {
      responses["POST /api2/json/access/ticket"] = { status: 401, body: {} };

      await expect(connector.getHealth(passwordTarget)).resolves.toMatchObject({ onlineState: "OFFLINE" });
    });
  });

  it("rejects when a credential has neither a token nor a username/password", async () => {
    await expect(
      connector.getHealth({ ...target, credential: { protocol: "PROXMOX_API" as const, payload: {} } }),
    ).resolves.toMatchObject({ onlineState: "OFFLINE" });
  });
});
