import { IDENTITY_FACTS_COMMAND, parseIdentityFacts, parseNeighborTable, parseStorageOverview, STORAGE_OVERVIEW_COMMAND } from "./system-facts";

describe("what a system says about itself", () => {
  it("the commands are constants that only read: nothing in them writes, removes, repairs or formats", () => {
    for (const command of [IDENTITY_FACTS_COMMAND, STORAGE_OVERVIEW_COMMAND]) {
      expect(command).not.toMatch(/\b(rm|mv|dd|mkfs\w*|fsck|wipefs|parted|fdisk|sgdisk|mount|umount|zpool (create|destroy|import|export|scrub|clear|offline|online|replace|add|remove)|mdadm|smartctl (-t|--test|-s|--set|-X)|tee|chmod|chown|sed -i)\b/);
      expect(command).not.toMatch(/(^|[^2&])>\s*(?!\/dev\/null)[^&]/); // no redirection into anything but /dev/null
      expect(command).not.toContain("${"); // nothing is interpolated into it
    }
  });

  it("reads a virtual machine: its system, that it is virtual, and what the hypervisor calls it", () => {
    const facts = parseIdentityFacts(
      ['##os', 'PRETTY_NAME="Ubuntu 24.04.1 LTS"', "ID=ubuntu", "Linux 6.8.0-45-generic x86_64", "##virt", "kvm", "##dmi", "QEMU", "Standard PC (i440FX + PIIX, 1996)", "1", "##host", "web-1", "##mac", "00:00:00:00:00:00", "bc:24:11:12:34:56", "##product"].join("\n"),
    );

    expect(facts).toEqual({ os: "Ubuntu 24.04.1 LTS", virtualization: "kvm", manufacturer: "QEMU", model: "Standard PC (i440FX + PIIX, 1996)", chassis: undefined, hostname: "web-1", hardwareAddresses: ["BC:24:11:12:34:56"], products: [] });
  });

  it("reads bare metal and a NAS system, and ignores the placeholders firmware leaves behind", () => {
    const dell = parseIdentityFacts(['##os', 'PRETTY_NAME="Debian GNU/Linux 12 (bookworm)"', "##virt", "none", "##dmi", "Dell Inc.", "PowerEdge R730", "23", "##host", "pve01", "##mac", "##product", "Proxmox Virtual Environment"].join("\n"));
    expect(dell).toMatchObject({ virtualization: "none", manufacturer: "Dell Inc.", model: "PowerEdge R730", chassis: "server", products: ["Proxmox Virtual Environment"] });

    const whitebox = parseIdentityFacts(["##os", "Linux 4.4.302+ x86_64", "##virt", "unknown", "##dmi", "To Be Filled By O.E.M.", "Default string", "", "##host", "nas01", "##mac", "##product", "Synology DSM"].join("\n"));
    expect(whitebox).toMatchObject({ os: "Linux 4.4.302+ x86_64", virtualization: undefined, manufacturer: undefined, model: undefined, products: ["Synology DSM"] });
  });

  it("says nothing rather than something wrong when the system printed nothing", () => {
    expect(parseIdentityFacts("")).toEqual({ os: undefined, virtualization: undefined, manufacturer: undefined, model: undefined, chassis: undefined, hostname: undefined, hardwareAddresses: [], products: [] });
  });
});

describe("storage: what could be read, and what could not", () => {
  const healthy = [
    "##lsblk",
    '{"blockdevices":[{"name":"sda","type":"disk","size":4000787030016,"rota":true,"model":"WDC WD40EFRX","serial":"WD-1","tran":"sata"},{"name":"sdb","type":"disk","size":4000787030016,"rota":true,"model":"WDC WD40EFRX","serial":"WD-2","tran":"sata"},{"name":"sda1","type":"part","size":1}]}',
    "##df",
    "Filesystem     Type 1B-blocks       Used  Available Capacity Mounted on",
    "/dev/md0       ext4 3998000000000 2998500000000 999500000000 75% /srv/data",
    "tank/media     zfs  1000000000000 100000000000 900000000000 10% /tank/my media",
    "##zpool",
    "tank\t1000000000000\t100000000000\tONLINE",
    "##mdstat",
    "Personalities : [raid1]",
    "md0 : active raid1 sdb1[1] sda1[0]",
    "      3906886464 blocks super 1.2 [2/2] [UU]",
    "##exports",
    "/srv/data 192.168.0.0/24(rw,sync)",
    "##smb",
    "[global]",
    "[media]",
    "\tpath = /tank/my media",
    "[homes]",
    "\tpath = /home/%S",
    "##smart",
    "sda|SMART overall-health self-assessment test result: PASSED",
    "sdb|SMART overall-health self-assessment test result: PASSED",
  ].join("\n");

  it("reads disks, their own health verdicts, pools, filesystems and shares", () => {
    const storage = parseStorageOverview(healthy);

    expect(storage.disks).toEqual([
      { name: "sda", sizeBytes: 4000787030016, model: "WDC WD40EFRX", serial: "WD-1", transport: "sata", rotational: true, health: "passed", healthDetail: undefined },
      { name: "sdb", sizeBytes: 4000787030016, model: "WDC WD40EFRX", serial: "WD-2", transport: "sata", rotational: true, health: "passed", healthDetail: undefined },
    ]);
    expect(storage.pools).toEqual([
      { kind: "zfs", name: "tank", sizeBytes: 1000000000000, usedBytes: 100000000000, state: "ONLINE", healthy: true },
      { kind: "md", name: "md0", state: "active", healthy: true },
    ]);
    expect(storage.filesystems).toEqual([
      { mount: "/srv/data", type: "ext4", source: "/dev/md0", sizeBytes: 3998000000000, usedBytes: 2998500000000, usedPercent: 75 },
      { mount: "/tank/my media", type: "zfs", source: "tank/media", sizeBytes: 1000000000000, usedBytes: 100000000000, usedPercent: 10 },
    ]);
    expect(storage.shares).toEqual([
      { protocol: "NFS", name: "/srv/data", path: "/srv/data" },
      { protocol: "SMB", name: "media", path: "/tank/my media" },
    ]);
    expect(storage.undetermined).toEqual([]);
  });

  it("reports degraded and failing storage as exactly that", () => {
    const storage = parseStorageOverview(
      healthy
        .replace("tank\t1000000000000\t100000000000\tONLINE", "tank\t1000000000000\t100000000000\tDEGRADED")
        .replace("[2/2] [UU]", "[2/1] [U_]")
        .replace("sdb|SMART overall-health self-assessment test result: PASSED", "sdb|SMART overall-health self-assessment test result: FAILED!"),
    );

    expect(storage.pools).toEqual([expect.objectContaining({ name: "tank", state: "DEGRADED", healthy: false }), expect.objectContaining({ name: "md0", state: "degraded", healthy: false })]);
    expect(storage.disks[1]).toMatchObject({ name: "sdb", health: "failed" });
  });

  it("health it could not read is unknown — with the reason — never assumed good", () => {
    const notRoot = parseStorageOverview(healthy.replace(/sd([ab])\|SMART overall-health[^\n]*/g, "sd$1|Smartctl open device: /dev/sd$1 failed: Permission denied"));
    expect(notRoot.disks.map((disk) => [disk.health, disk.healthDetail])).toEqual([["unknown", "not permitted to read (needs root)"], ["unknown", "not permitted to read (needs root)"]]);
    expect(notRoot.undetermined).toEqual(["Disk health is unknown for some disks: reading it needs root, and this credential is not root."]);

    const noTool = parseStorageOverview(healthy.replace(/##smart[\s\S]*$/, "##smart\nunavailable"));
    expect(noTool.disks.every((disk) => disk.health === "unknown" && disk.healthDetail === "smartctl is not installed")).toBe(true);
    expect(noTool.undetermined).toEqual(["Disk health is unknown: smartctl is not installed on this system."]);

    const silent = parseStorageOverview(healthy.replace("sda|SMART overall-health self-assessment test result: PASSED", "sda|"));
    expect(silent.disks[0]).toMatchObject({ health: "unknown", healthDetail: "the disk reported no health status" });
  });

  it("a system that offers nothing says so, section by section, instead of looking empty and fine", () => {
    const storage = parseStorageOverview(["##lsblk", "unavailable", "##df", "unavailable", "##zpool", "unavailable", "##mdstat", "unavailable", "##exports", "unavailable", "##smb", "unavailable", "##smart", "unavailable"].join("\n"));

    expect(storage).toMatchObject({ disks: [], pools: [], filesystems: [], shares: [] });
    expect(storage.undetermined).toEqual(["Disks could not be listed (lsblk is not available on this system).", "Filesystem usage could not be read."]);
    expect(parseStorageOverview("").undetermined.length).toBe(2);
    expect(parseStorageOverview("##lsblk\n{not json").undetermined[0]).toMatch(/could not be read/);
  });
});

describe("a device's neighbour table", () => {
  it("reads both forms, and leaves out neighbours that never answered", () => {
    expect(
      parseNeighborTable(
        ["192.168.0.20 dev eth0 lladdr 00:11:32:aa:bb:cc REACHABLE", "192.168.0.44 dev eth0  FAILED", "192.168.0.45 dev eth0 lladdr 00:00:00:00:00:00 STALE", "fe80::1 dev eth0 lladdr aa:bb:cc:dd:ee:ff router STALE", "? (192.168.0.1) at 3c:37:86:1:2:3 on en0 ifscope [ethernet]", "? (192.168.0.9) at (incomplete) on en0"].join("\n"),
      ),
    ).toEqual([
      { ip: "192.168.0.20", mac: "00:11:32:AA:BB:CC" },
      { ip: "192.168.0.1", mac: "3C:37:86:01:02:03" },
    ]);
  });
});
