import { BadRequestException } from "@nestjs/common";
import { cidrSize, hostAddressesOf, isCidrWithin, isIpWithinCidr, isValidCidr, LIVENESS_PORTS, NetworkDiscoveryService } from "./network-discovery.service";

const execFileMock = jest.fn();
jest.mock("node:child_process", () => ({
  execFile: (...args: unknown[]) => execFileMock(...args),
}));
jest.mock("node:os", () => ({
  networkInterfaces: jest.fn(() => ({
    en0: [{ address: "192.168.1.50", family: "IPv4", mac: "aa:bb:cc:dd:ee:ff", internal: false, cidr: "192.168.1.50/24" }],
    lo0: [{ address: "127.0.0.1", family: "IPv4", mac: "00:00:00:00:00:00", internal: true, cidr: "127.0.0.1/8" }],
  })),
}));

const readFileMock = jest.fn();
jest.mock("node:fs/promises", () => ({
  readFile: (...args: unknown[]) => readFileMock(...args),
}));

const createConnectionMock = jest.fn();
jest.mock("node:net", () => ({
  createConnection: (...args: unknown[]) => createConnectionMock(...args),
}));

function fakeSocket() {
  const listeners: Record<string, (arg?: unknown) => void> = {};
  return {
    once: (event: string, cb: (arg?: unknown) => void) => {
      listeners[event] = cb;
    },
    on: jest.fn(),
    removeAllListeners: jest.fn(),
    destroy: jest.fn(),
    emit(event: string, arg?: unknown) {
      listeners[event]?.(arg);
    },
  };
}

function mockExecOnce(result: { stdout?: string; stderr?: string } | Error) {
  execFileMock.mockImplementationOnce((...args: unknown[]) => {
    const callback = args[args.length - 1] as (err: Error | null, result?: { stdout: string; stderr: string }) => void;
    if (result instanceof Error) callback(result);
    else callback(null, { stdout: result.stdout ?? "", stderr: result.stderr ?? "" });
  });
}

describe("NetworkDiscoveryService", () => {
  const service = new NetworkDiscoveryService();

  beforeEach(() => execFileMock.mockReset());

  it("lists local interfaces from the real OS network stack, including internal ones", () => {
    const interfaces = service.listLocalInterfaces();

    expect(interfaces).toEqual([
      { name: "en0", address: "192.168.1.50", family: "IPv4", mac: "aa:bb:cc:dd:ee:ff", internal: false, cidr: "192.168.1.50/24" },
      { name: "lo0", address: "127.0.0.1", family: "IPv4", mac: "00:00:00:00:00:00", internal: true, cidr: "127.0.0.1/8" },
    ]);
  });

  it("parses the default gateway from `route -n get default`", async () => {
    mockExecOnce({
      stdout: "   route to: default\ndestination: default\n       mask: default\n    gateway: 192.168.0.1\n  interface: en0\n",
    });

    await expect(service.getDefaultGateway()).resolves.toBe("192.168.0.1");
  });

  it("returns undefined (not throwing) when there is no default route", async () => {
    mockExecOnce(new Error("route: writing to routing socket: not in table"));

    await expect(service.getDefaultGateway()).resolves.toBeUndefined();
  });

  it("parses macOS arp -a output into ip/mac/interface rows", async () => {
    mockExecOnce({
      stdout: "router.home (192.168.1.1) at a1:b2:c3:d4:e5:f6 on en0 ifscope [ethernet]\nincomplete (192.168.1.99) at (incomplete) on en0 ifscope [ethernet]\n",
    });

    const neighbors = await service.listArpNeighbors();

    expect(neighbors).toEqual([{ ip: "192.168.1.1", mac: "a1:b2:c3:d4:e5:f6", interface: "en0" }]);
  });

  it("rejects an invalid IP before shelling out to ping", async () => {
    await expect(service.checkReachability("not-an-ip")).rejects.toThrow(BadRequestException);
    expect(execFileMock).not.toHaveBeenCalled();
  });

  it("reports unreachable (false) rather than throwing when ping fails", async () => {
    mockExecOnce(new Error("ping: timeout"));

    await expect(service.checkReachability("10.0.0.99")).resolves.toBe(false);
  });

  it("reports reachable (true) when ping succeeds", async () => {
    mockExecOnce({ stdout: "1 packets transmitted, 1 received" });

    await expect(service.checkReachability("10.0.0.1")).resolves.toBe(true);
  });

  it("rejects an invalid CIDR before checking for nmap", async () => {
    await expect(service.runNmapPingSweep("not-a-cidr")).rejects.toThrow(BadRequestException);
    expect(execFileMock).not.toHaveBeenCalled();
  });

  it("gives a clear error when nmap is not installed, rather than attempting to install it", async () => {
    mockExecOnce(new Error("which: nmap not found"));

    await expect(service.runNmapPingSweep("192.168.1.0/24")).rejects.toThrow(/nmap is not installed/);
  });

  it("parses nmap -sn output into a list of live hosts", async () => {
    mockExecOnce({ stdout: "" }); // `which nmap` succeeds
    mockExecOnce({
      stdout: "Nmap scan report for 192.168.1.1\nNmap scan report for beelink (192.168.1.20)\n",
    });

    const hosts = await service.runNmapPingSweep("192.168.1.0/24");

    expect(hosts).toEqual(["192.168.1.1", "192.168.1.20"]);
    expect(execFileMock.mock.calls[1][0]).toBe("nmap");
    expect(execFileMock.mock.calls[1][1]).toEqual(["-sn", "192.168.1.0/24"]);
  });

  describe("probeTcpPort", () => {
    beforeEach(() => createConnectionMock.mockReset());

    it("resolves true when the socket connects", async () => {
      const socket = fakeSocket();
      createConnectionMock.mockReturnValue(socket);

      const probe = service.probeTcpPort("192.168.1.1", 22);
      socket.emit("connect");

      await expect(probe).resolves.toBe(true);
    });

    it("resolves false on timeout rather than throwing", async () => {
      const socket = fakeSocket();
      createConnectionMock.mockReturnValue(socket);

      const probe = service.probeTcpPort("192.168.1.1", 22);
      socket.emit("timeout");

      await expect(probe).resolves.toBe(false);
    });

    it("resolves false on a connection error (e.g. refused) rather than throwing", async () => {
      const socket = fakeSocket();
      createConnectionMock.mockReturnValue(socket);

      const probe = service.probeTcpPort("192.168.1.1", 8006);
      socket.emit("error");

      await expect(probe).resolves.toBe(false);
    });

    it("rejects an invalid IP before ever attempting a connection", async () => {
      await expect(service.probeTcpPort("not-an-ip", 22)).rejects.toThrow(BadRequestException);
      expect(createConnectionMock).not.toHaveBeenCalled();
    });
  });
});

describe("isIpWithinCidr", () => {
  it("returns true for an IP inside the range", () => {
    expect(isIpWithinCidr("192.168.1.42", "192.168.1.0/24")).toBe(true);
  });

  it("returns false for an IP outside the range", () => {
    expect(isIpWithinCidr("10.0.0.1", "192.168.1.0/24")).toBe(false);
  });

  it("respects the prefix length, not just the first three octets", () => {
    expect(isIpWithinCidr("192.168.1.200", "192.168.1.0/25")).toBe(false);
    expect(isIpWithinCidr("192.168.1.100", "192.168.1.0/25")).toBe(true);
  });

  it("throws for a malformed CIDR rather than silently authorizing nothing or everything", () => {
    expect(() => isIpWithinCidr("192.168.1.1", "not-a-cidr")).toThrow();
  });

  it("returns false (not throw) for a malformed IP", () => {
    expect(isIpWithinCidr("not-an-ip", "192.168.1.0/24")).toBe(false);
  });
});

describe("address ranges", () => {
  it("knows when one range lies inside another", () => {
    expect(isCidrWithin("192.168.0.128/25", "192.168.0.0/24")).toBe(true);
    expect(isCidrWithin("192.168.0.0/24", "192.168.0.0/24")).toBe(true);
    expect(isCidrWithin("192.168.0.77/24", "192.168.0.1/24")).toBe(true); // host bits are ignored
    expect(isCidrWithin("192.168.0.0/23", "192.168.0.0/24")).toBe(false);
    expect(isCidrWithin("192.168.1.0/24", "192.168.0.0/24")).toBe(false);
    expect(isCidrWithin("0.0.0.0/0", "192.168.0.0/24")).toBe(false);
    expect(isCidrWithin("200.1.1.0/24", "128.0.0.0/1")).toBe(true); // no sign trouble above 127.x
    expect(() => isCidrWithin("192.168.0.0/24", "anything")).toThrow();
  });

  it("rejects out-of-range octets and prefixes that only look like a CIDR", () => {
    expect(isValidCidr("192.168.0.0/24")).toBe(true);
    for (const bad of ["192.168.0.0/33", "256.1.1.1/24", "192.168.0.0", "192.168.0.0/24 ", "192.168.0.0/24;id", ""]) expect(isValidCidr(bad)).toBe(false);
  });

  it("counts addresses and lists the ones a host can have", () => {
    expect(cidrSize("192.168.0.0/24")).toBe(256);
    expect(cidrSize("10.0.0.0/22")).toBe(1024);
    expect(hostAddressesOf("192.168.0.9/30")).toEqual(["192.168.0.9", "192.168.0.10"]);
    expect(hostAddressesOf("192.168.0.4/31")).toEqual(["192.168.0.4", "192.168.0.5"]);
    expect(hostAddressesOf("192.168.0.7/32")).toEqual(["192.168.0.7"]);
    const hosts = hostAddressesOf("192.168.0.0/24");
    expect([hosts.length, hosts[0], hosts.at(-1)]).toEqual([254, "192.168.0.1", "192.168.0.254"]);
  });
});

describe("NetworkDiscoveryService without the host's tools (Linux, containers)", () => {
  const service = new NetworkDiscoveryService();
  const missing = () => Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" });
  /** Answers every connection attempt by what `answer(ip, port)` says. */
  function network(answer: (ip: string, port: number) => "accept" | "refuse" | "silent") {
    createConnectionMock.mockImplementation(({ host, port }: { host: string; port: number }) => {
      const socket = fakeSocket();
      const reply = answer(host, port);
      setImmediate(() => (reply === "accept" ? socket.emit("connect") : reply === "refuse" ? socket.emit("error", { code: "ECONNREFUSED" }) : socket.emit("timeout")));
      return socket;
    });
  }

  beforeEach(() => {
    execFileMock.mockReset();
    createConnectionMock.mockReset();
    readFileMock.mockReset();
  });

  it("reads the default gateway from the kernel's routing table", async () => {
    mockExecOnce(missing());
    readFileMock.mockResolvedValue(
      "Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\t\tMTU\tWindow\tIRTT\n" +
        "eth0\t0000A8C0\t00000000\t0001\t0\t0\t0\t00FFFFFF\t0\t0\t0\n" +
        "eth0\t00000000\t0100A8C0\t0003\t0\t0\t0\t00000000\t0\t0\t0\n",
    );

    await expect(service.getDefaultGateway()).resolves.toBe("192.168.0.1");
    expect(readFileMock).toHaveBeenCalledWith("/proc/net/route", "utf8");
  });

  it("has no gateway, rather than an error, where neither source exists", async () => {
    mockExecOnce(missing());
    readFileMock.mockRejectedValue(missing());

    await expect(service.getDefaultGateway()).resolves.toBeUndefined();
  });

  it("reads neighbours from the kernel's table, leaving out hosts that never answered", async () => {
    mockExecOnce(missing());
    readFileMock.mockResolvedValue(
      "IP address       HW type     Flags       HW address            Mask     Device\n" +
        "192.168.0.1      0x1         0x2         3c:37:86:aa:bb:cc     *        eth0\n" +
        "192.168.0.44     0x1         0x0         00:00:00:00:00:00     *        eth0\n" +
        "192.168.0.50     0x1         0x2         bc:24:11:00:11:22     *        eth0\n",
    );

    await expect(service.listArpNeighbors()).resolves.toEqual([
      { ip: "192.168.0.1", mac: "3c:37:86:aa:bb:cc", interface: "eth0" },
      { ip: "192.168.0.50", mac: "bc:24:11:00:11:22", interface: "eth0" },
    ]);
  });

  it("sees no neighbours, rather than failing the scan, where there is no table at all", async () => {
    mockExecOnce(missing());
    readFileMock.mockRejectedValue(missing());

    await expect(service.listArpNeighbors()).resolves.toEqual([]);
  });

  it("a host that accepts or refuses a connection is there; one that stays silent is not", async () => {
    network((ip, port) => (ip === "10.0.0.1" && port === 443 ? "accept" : ip === "10.0.0.2" ? "refuse" : "silent"));

    await expect(service.isAliveOverTcp("10.0.0.1")).resolves.toBe(true);
    await expect(service.isAliveOverTcp("10.0.0.2")).resolves.toBe(true);
    await expect(service.isAliveOverTcp("10.0.0.3")).resolves.toBe(false);
    expect(new Set(createConnectionMock.mock.calls.map(([options]) => options.port))).toEqual(new Set(LIVENESS_PORTS));
  });

  it("falls back to that check when there is no ping tool, instead of calling everything down", async () => {
    mockExecOnce(missing());
    network(() => "refuse");

    await expect(service.checkReachability("10.0.0.2")).resolves.toBe(true);
  });

  it("uses a timeout, never a hop limit, for ping on Linux", async () => {
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { value: "linux" });
    try {
      mockExecOnce({ stdout: "1 packets transmitted, 1 received" });
      await service.checkReachability("10.0.0.2");
      expect(execFileMock.mock.calls[0][1]).toEqual(["-c", "1", "-W", "2", "10.0.0.2"]);
    } finally {
      Object.defineProperty(process, "platform", platform);
    }
  });

  it("sweeps exactly the host addresses of the range, a few at a time, and returns the ones that answered", async () => {
    let inFlight = 0;
    let peak = 0;
    createConnectionMock.mockImplementation(({ host }: { host: string }) => {
      const socket = fakeSocket();
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      setTimeout(() => {
        inFlight -= 1;
        if (host === "192.168.7.20" || host === "192.168.7.3") socket.emit("error", { code: "ECONNREFUSED" });
        else socket.emit("timeout");
      }, 1);
      return socket;
    });

    await expect(service.tcpSweep("192.168.7.0/27", 4)).resolves.toEqual(["192.168.7.3", "192.168.7.20"]);
    const asked = new Set(createConnectionMock.mock.calls.map(([options]) => options.host));
    expect(asked.size).toBe(30);
    expect(asked.has("192.168.7.0")).toBe(false);
    expect(asked.has("192.168.7.31")).toBe(false);
    expect(asked.has("192.168.7.32")).toBe(false);
    expect(peak).toBeLessThanOrEqual(4 * LIVENESS_PORTS.length);
  });

  it("refuses to sweep something that is not a range", async () => {
    await expect(service.tcpSweep("192.168.7.0/24 && reboot")).rejects.toThrow(BadRequestException);
    expect(createConnectionMock).not.toHaveBeenCalled();
  });
});
