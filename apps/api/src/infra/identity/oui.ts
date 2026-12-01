import ouiRegistry from "oui-data";

/**
 * What a hardware (MAC) address can and cannot say.
 *
 * The first three octets are registered with the IEEE to whoever made
 * the *network interface*. That is often, but not always, who made the
 * device: a NAS and a laptop can carry the same Realtek or Intel
 * interface. So a registry match is offered as "interface made by …" —
 * a hint that supports other evidence, never an identification.
 *
 * The registry itself is the maintained `oui-data` package (the IEEE's
 * public assignments, refreshed by its maintainer), not a list kept
 * here. Two things the registry cannot know are added on top:
 *  - addresses a device made up for itself (the "locally administered"
 *    bit): phones and laptops randomize theirs per network, so there is
 *    no manufacturer to read — and saying so is more useful than a
 *    blank;
 *  - a handful of prefixes that mean "virtual interface", some of which
 *    are locally administered and so are in no registry at all.
 */
export interface HardwareAddress {
  /** Upper-case, colon-separated. */
  mac: string;
  /** Who the IEEE lists for the prefix, when it is a registered one. */
  vendor?: string;
  /** The address was made up by the device (locally administered) and
   * matches no known virtual-interface prefix: almost always a phone,
   * tablet or laptop using a private address. */
  randomized: boolean;
  /** The prefix belongs to a hypervisor or container runtime. */
  virtual?: string;
}

const VIRTUAL_PREFIXES: Record<string, string> = {
  "525400": "QEMU/KVM",
  "BC2411": "Proxmox VE (QEMU/KVM)",
  "005056": "VMware",
  "000C29": "VMware",
  "000569": "VMware",
  "001C14": "VMware",
  "00155D": "Microsoft Hyper-V",
  "00163E": "Xen",
  "080027": "VirtualBox",
  "001C42": "Parallels",
  "0242": "Docker",
};

const registry = ouiRegistry as Record<string, string>;

export function normalizeMac(value: string): string | undefined {
  const hex = value.replace(/[^0-9a-fA-F]/g, "").toUpperCase();
  if (hex.length !== 12 || hex === "000000000000" || hex === "FFFFFFFFFFFF") return undefined;
  return hex.match(/.{2}/g)?.join(":");
}

export function describeHardwareAddress(value: string): HardwareAddress | undefined {
  const mac = normalizeMac(value);
  if (!mac) return undefined;
  const hex = mac.replace(/:/g, "");
  const virtual = VIRTUAL_PREFIXES[hex.slice(0, 6)] ?? VIRTUAL_PREFIXES[hex.slice(0, 4)];
  const locallyAdministered = (Number.parseInt(hex.slice(0, 2), 16) & 0x02) !== 0;
  const listed = locallyAdministered ? undefined : registry[hex.slice(0, 6)];
  return {
    mac,
    vendor: listed ? tidyVendor(listed.split("\n")[0]) : undefined,
    randomized: locallyAdministered && !virtual,
    virtual,
  };
}

/** "Synology Incorporated" → "Synology"; leaves names that are not just a legal suffix alone. */
function tidyVendor(name: string): string {
  return name
    .replace(/[,.]?\s+(incorporated|inc|corporation|corp|co|ltd|limited|llc|gmbh|ag|s\.?a|b\.?v|technologies|technology|electronics|international|systems)\.?(?=$|[,\s])/gi, "")
    .replace(/[,.\s]+$/g, "")
    .trim() || name.trim();
}
