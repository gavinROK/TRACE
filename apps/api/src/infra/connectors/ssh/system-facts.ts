import type { StorageOverview } from "../connector.types";

/**
 * Fixed, read-only commands that ask a system about itself, and the
 * parsers for what they print.
 *
 * The commands are constants: no caller text is ever interpolated into
 * them, so they cannot be made to do anything else. They read files and
 * query status; they change nothing. `smartctl -H` asks a disk for its
 * own health verdict and writes nothing to it.
 *
 * What a command could not read it prints as `unavailable`, and the
 * parsers carry that through: "health unknown — smartctl is not
 * installed" is a result, an invented "healthy" is not.
 */
export const IDENTITY_FACTS_COMMAND = [
  "echo '##os'; (grep -E '^(PRETTY_NAME|ID)=' /etc/os-release 2>/dev/null); uname -srm 2>/dev/null",
  "echo '##virt'; (systemd-detect-virt 2>/dev/null || echo unknown)",
  "echo '##dmi'; (cat /sys/class/dmi/id/sys_vendor 2>/dev/null || echo); (cat /sys/class/dmi/id/product_name 2>/dev/null || echo); (cat /sys/class/dmi/id/chassis_type 2>/dev/null || echo)",
  "echo '##host'; (hostname 2>/dev/null || cat /etc/hostname 2>/dev/null)",
  "echo '##mac'; (cat /sys/class/net/*/address 2>/dev/null | sort -u | head -8)",
  "echo '##product'; ([ -f /etc/synoinfo.conf ] && echo 'Synology DSM'; [ -f /etc/unraid-version ] && echo 'Unraid'; [ -d /usr/share/openmediavault ] && echo 'OpenMediaVault'; (grep -qi truenas /etc/version 2>/dev/null && echo 'TrueNAS'); (command -v pveversion >/dev/null 2>&1 && echo 'Proxmox Virtual Environment'); (command -v proxmox-backup-manager >/dev/null 2>&1 && echo 'Proxmox Backup Server'); true)",
].join("; ");

export const STORAGE_OVERVIEW_COMMAND = [
  "echo '##lsblk'; (lsblk -J -b -o NAME,TYPE,SIZE,ROTA,MODEL,SERIAL,TRAN 2>/dev/null || echo unavailable)",
  "echo '##df'; (df -PT -B1 -x tmpfs -x devtmpfs -x squashfs -x overlay -x efivarfs 2>/dev/null || echo unavailable)",
  "echo '##zpool'; (command -v zpool >/dev/null 2>&1 && zpool list -H -p -o name,size,alloc,health 2>&1 || echo unavailable)",
  "echo '##mdstat'; (cat /proc/mdstat 2>/dev/null || echo unavailable)",
  "echo '##exports'; (grep -vE '^[[:space:]]*(#|$)' /etc/exports 2>/dev/null || echo unavailable)",
  "echo '##smb'; (command -v testparm >/dev/null 2>&1 && testparm -s 2>/dev/null | grep -E '^\\[|^[[:space:]]*path[[:space:]]*=' || echo unavailable)",
  "echo '##smart'; (command -v smartctl >/dev/null 2>&1 || echo unavailable); (command -v smartctl >/dev/null 2>&1 && for d in $(lsblk -dn -o NAME,TYPE 2>/dev/null | awk '$2==\"disk\"{print $1}' | head -24); do printf '%s|' \"$d\"; (smartctl -H \"/dev/$d\" 2>&1 | grep -iE 'overall-health|SMART Health Status|Permission denied|Operation not permitted|Unable to detect|requires option' | head -1); echo; done; true)",
].join("; ");

function sections(output: string): Map<string, string[]> {
  const result = new Map<string, string[]>();
  let current: string[] | undefined;
  for (const line of output.split(/\r?\n/)) {
    const header = /^##(\w+)$/.exec(line.trim());
    if (header) {
      current = [];
      result.set(header[1], current);
    } else if (current && line.trim() !== "") current.push(line);
  }
  return result;
}

export interface IdentityFacts {
  os?: string;
  virtualization?: string;
  manufacturer?: string;
  model?: string;
  chassis?: string;
  hostname?: string;
  hardwareAddresses: string[];
  products: string[];
}

const CHASSIS: Record<string, string> = { "3": "desktop", "4": "desktop", "6": "desktop", "7": "desktop", "8": "laptop", "9": "laptop", "10": "laptop", "13": "all-in-one", "14": "laptop", "17": "server", "23": "server", "31": "laptop", "32": "laptop" };
/** Placeholder strings firmware vendors leave in DMI fields: they say nothing. */
const DMI_NOISE = /^(to be filled by o\.?e\.?m\.?|default string|system manufacturer|system product name|not specified|none|unknown|o\.e\.m\.)$/i;

export function parseIdentityFacts(output: string): IdentityFacts {
  const section = sections(output);
  const os = section.get("os") ?? [];
  const pretty = os.map((line) => /^PRETTY_NAME="?([^"]+)"?$/.exec(line.trim())?.[1]).find(Boolean);
  const kernel = os.find((line) => !/^[A-Z_]+=/.test(line.trim()))?.trim();
  const virt = (section.get("virt") ?? [])[0]?.trim().toLowerCase();
  const [vendor, product, chassis] = (section.get("dmi") ?? []).map((line) => line.trim());
  const clean = (value: string | undefined) => (value && !DMI_NOISE.test(value) ? value.slice(0, 120) : undefined);
  return {
    os: (pretty ?? kernel)?.slice(0, 120),
    virtualization: virt && virt !== "unknown" && /^[a-z0-9-]+$/.test(virt) ? virt : undefined,
    manufacturer: clean(vendor),
    model: clean(product),
    chassis: chassis ? CHASSIS[chassis] : undefined,
    hostname: (section.get("host") ?? [])[0]?.trim().slice(0, 120) || undefined,
    hardwareAddresses: (section.get("mac") ?? []).map((line) => line.trim().toUpperCase()).filter((mac) => /^([0-9A-F]{2}:){5}[0-9A-F]{2}$/.test(mac) && mac !== "00:00:00:00:00:00"),
    products: (section.get("product") ?? []).map((line) => line.trim().slice(0, 80)),
  };
}

export function parseStorageOverview(output: string): StorageOverview {
  const section = sections(output);
  const unavailable = (name: string) => (section.get(name) ?? ["unavailable"]).some((line) => line.trim() === "unavailable");
  const undetermined: string[] = [];
  const overview: StorageOverview = { disks: [], pools: [], filesystems: [], shares: [], undetermined };

  // SMART verdicts, by disk name.
  const smart = new Map<string, { health: "passed" | "failed" | "unknown"; detail?: string }>();
  const smartInstalled = !unavailable("smart");
  for (const line of section.get("smart") ?? []) {
    const [name, verdict = ""] = line.split("|");
    if (!name || name.trim() === "unavailable" || !/^[\w-]+$/.test(name.trim())) continue;
    const text = verdict.trim();
    // Only the disk's own verdict line counts. "failed: Permission denied" is TRACE failing to
    // read the disk, not the disk failing — it must never be reported as a failing disk.
    const verdictText = /(?:overall-health self-assessment test result|SMART Health Status):\s*(.+)$/i.exec(text)?.[1];
    const health = !verdictText ? "unknown" : /^(PASSED|OK)\b/i.test(verdictText) ? "passed" : "failed";
    smart.set(name.trim(), { health, detail: health === "unknown" ? (/denied|not permitted/i.test(text) ? "not permitted to read (needs root)" : text ? text.slice(0, 120) : "the disk reported no health status") : undefined });
  }

  if (unavailable("lsblk")) undetermined.push("Disks could not be listed (lsblk is not available on this system).");
  else {
    try {
      const parsed = JSON.parse((section.get("lsblk") ?? []).join("\n")) as { blockdevices?: Record<string, unknown>[] };
      for (const device of parsed.blockdevices ?? []) {
        if (device.type !== "disk" || typeof device.name !== "string") continue;
        const verdict = smart.get(device.name);
        const text = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim().slice(0, 80) : undefined);
        overview.disks.push({
          name: device.name,
          sizeBytes: Number(device.size) || undefined,
          model: text(device.model),
          serial: text(device.serial),
          transport: text(device.tran),
          rotational: device.rota === true || device.rota === "1" ? true : device.rota === false || device.rota === "0" ? false : undefined,
          health: verdict?.health ?? "unknown",
          healthDetail: verdict?.detail ?? (verdict ? undefined : smartInstalled ? "the disk reported no health status" : "smartctl is not installed"),
        });
      }
    } catch {
      undetermined.push("Disks could not be listed (the system's answer could not be read).");
    }
  }
  if (!smartInstalled && overview.disks.length > 0) undetermined.push("Disk health is unknown: smartctl is not installed on this system.");
  else if (overview.disks.some((disk) => disk.healthDetail?.includes("needs root"))) undetermined.push("Disk health is unknown for some disks: reading it needs root, and this credential is not root.");

  if (unavailable("df")) undetermined.push("Filesystem usage could not be read.");
  else {
    for (const line of (section.get("df") ?? []).slice(1)) {
      const fields = line.trim().split(/\s+/);
      if (fields.length < 7) continue;
      const [source, type, size, used, , , ...mount] = fields;
      const sizeBytes = Number(size);
      const usedBytes = Number(used);
      if (!Number.isFinite(sizeBytes) || sizeBytes <= 0) continue;
      overview.filesystems.push({ mount: mount.join(" "), type, source, sizeBytes, usedBytes, usedPercent: Math.round((usedBytes / sizeBytes) * 1000) / 10 });
    }
  }

  if (!unavailable("zpool")) {
    for (const line of section.get("zpool") ?? []) {
      const [name, size, alloc, health] = line.trim().split(/\s+/);
      if (!name || !health || !/^[A-Z]+$/.test(health)) continue;
      overview.pools.push({ kind: "zfs", name, sizeBytes: Number(size) || undefined, usedBytes: Number(alloc) || undefined, state: health, healthy: health === "ONLINE" });
    }
  }
  if (!unavailable("mdstat")) {
    const lines = section.get("mdstat") ?? [];
    lines.forEach((line, index) => {
      const array = /^(md\d+)\s*:\s*(\w+)/.exec(line);
      if (!array) return;
      const members = /\[([U_]+)\]/.exec(lines[index + 1] ?? "")?.[1];
      const degraded = members ? members.includes("_") : false;
      overview.pools.push({ kind: "md", name: array[1], state: array[2] === "active" ? (degraded ? "degraded" : "active") : array[2], healthy: array[2] === "active" && !degraded });
    });
  }

  if (!unavailable("exports")) {
    for (const line of section.get("exports") ?? []) {
      const path = line.trim().split(/\s+/)[0];
      if (path?.startsWith("/")) overview.shares.push({ protocol: "NFS", name: path, path });
    }
  }
  if (!unavailable("smb")) {
    let share: string | undefined;
    for (const line of section.get("smb") ?? []) {
      const header = /^\[(.+)\]$/.exec(line.trim());
      if (header) share = header[1];
      else if (share && !["global", "printers", "print$", "homes"].includes(share)) {
        const path = /path\s*=\s*(.+)$/.exec(line)?.[1]?.trim();
        if (path) overview.shares.push({ protocol: "SMB", name: share, path });
      }
    }
  }
  return overview;
}

/** `ip neigh` or `arp -an` output → address pairs. Incomplete entries are left out. */
export function parseNeighborTable(output: string): { ip: string; mac: string }[] {
  const neighbors: { ip: string; mac: string }[] = [];
  for (const line of output.split(/\r?\n/)) {
    const linux = /^(\d{1,3}(?:\.\d{1,3}){3})\s.*\blladdr\s+([0-9a-fA-F:]{17})\b(?!.*\b(FAILED|INCOMPLETE)\b)/.exec(line.trim());
    const bsd = /\((\d{1,3}(?:\.\d{1,3}){3})\)\s+at\s+([0-9a-fA-F:]{11,17})\b/.exec(line);
    const match = linux ?? bsd;
    if (!match) continue;
    const mac = match[2].split(":").map((octet) => octet.padStart(2, "0")).join(":").toUpperCase();
    if (/^([0-9A-F]{2}:){5}[0-9A-F]{2}$/.test(mac) && mac !== "00:00:00:00:00:00") neighbors.push({ ip: match[1], mac });
  }
  return neighbors;
}
