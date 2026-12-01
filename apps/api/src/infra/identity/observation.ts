import type { InfraDeviceCategory } from "@prisma/client";

/**
 * One thing TRACE observed about a device, and where it observed it.
 *
 * Identification is built only from observations like these — never
 * from a guess with nothing under it. Each is a fact about what was
 * seen ("port 5001 answers", "the page is titled Synology DiskStation",
 * "its hardware address is registered to Synology"), not a conclusion.
 * The conclusion — what the device probably is, and how sure TRACE is —
 * is drawn from them by rule in `classifier.ts`, and every conclusion
 * names the observations it rests on.
 */
export interface Observation {
  /** Where it came from. Unauthenticated: `port`, `ssh-banner`, `http`,
   * `tls`, `mdns`, `ssdp`, `netbios`, `reverse-dns`, `arp`, `oui`,
   * `gateway`. Authenticated (a real sign-in read it from the device):
   * `ssh-facts`, `proxmox`, `venya`. */
  source: ObservationSource;
  /** What it says something about. */
  kind: string;
  value: string;
  /** Bounded supporting detail: the banner, the header, the record. */
  detail?: string;
}

export type ObservationSource =
  | "port"
  | "ssh-banner"
  | "http"
  | "tls"
  | "mdns"
  | "ssdp"
  | "netbios"
  | "reverse-dns"
  | "arp"
  | "oui"
  | "gateway"
  | "ssh-facts"
  | "proxmox"
  | "venya";

/** Sources that required signing in to the device: what they say is
 * what the device says about itself, not an inference from outside. */
export const AUTHENTICATED_SOURCES: ReadonlySet<ObservationSource> = new Set(["ssh-facts", "proxmox", "venya"]);

export type ConfidenceLabel = "high" | "likely" | "uncertain" | "unknown";

export interface Attribute {
  value: string;
  /** 0–100. */
  confidence: number;
  /** In a few words, what it rests on. */
  because: string;
}

export interface Classification {
  category: InfraDeviceCategory;
  /** 0–100: how well the evidence supports the category. */
  confidence: number;
  confidenceLabel: ConfidenceLabel;
  /** What to call it in one line: "Synology NAS (DSM)", "Linux server", "Unknown device". */
  label: string;
  /** A name the device gives itself, when it gives one. */
  hostname?: string;
  manufacturer?: Attribute;
  model?: Attribute;
  operatingSystem?: Attribute;
  /** What it does, where that could be observed: "Shares files over SMB, NFS". */
  roles: string[];
  /** Why: each claim with the observation it rests on, strongest first. */
  reasons: { claim: string; because: string; weight: number }[];
  /** What a person should know before relying on this. */
  caveats: string[];
}

export const CATEGORY_LABEL: Record<InfraDeviceCategory, string> = {
  PHYSICAL_SERVER: "Physical server",
  SERVER: "Server",
  HYPERVISOR: "Hypervisor",
  VIRTUAL_MACHINE: "Virtual machine",
  CONTAINER: "Container",
  ROUTER: "Router",
  FIREWALL: "Firewall",
  MANAGED_SWITCH: "Switch",
  ACCESS_POINT: "Wireless access point",
  NAS: "NAS",
  STORAGE_DEVICE: "Storage device",
  PRINTER: "Printer",
  KVM: "Remote management controller",
  WORKSTATION: "Workstation",
  MOBILE_DEVICE: "Phone or tablet",
  IOT_DEVICE: "Smart device",
  GENERIC_NETWORK_DEVICE: "Network device",
  UNKNOWN: "Unknown device",
};
