import { Box, CircleHelp, Cpu, Database, HardDrive, Keyboard, Layers, Monitor, Network, Plug, Printer, Router, Server, Shield, Smartphone, Wifi, type LucideIcon } from "lucide-react";
import type { ConfidenceLabel, InfraDeviceCategory, InfraDeviceSummary, InfraOnlineState } from "./infra-types";
import type { Tone } from "@/components/ui";

/** What each kind of device is called, as a person would say it. */
export const KIND_LABEL: Record<InfraDeviceCategory, string> = {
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

export const KIND_ICON: Record<InfraDeviceCategory, LucideIcon> = {
  PHYSICAL_SERVER: Server,
  SERVER: Server,
  HYPERVISOR: Cpu,
  VIRTUAL_MACHINE: Layers,
  CONTAINER: Box,
  ROUTER: Router,
  FIREWALL: Shield,
  MANAGED_SWITCH: Network,
  ACCESS_POINT: Wifi,
  NAS: HardDrive,
  STORAGE_DEVICE: Database,
  PRINTER: Printer,
  KVM: Keyboard,
  WORKSTATION: Monitor,
  MOBILE_DEVICE: Smartphone,
  IOT_DEVICE: Plug,
  GENERIC_NETWORK_DEVICE: Network,
  UNKNOWN: CircleHelp,
};

/** The kinds, in the order a person picking one would look for them. */
export const KINDS: InfraDeviceCategory[] = [
  "SERVER", "PHYSICAL_SERVER", "HYPERVISOR", "VIRTUAL_MACHINE", "CONTAINER", "NAS", "STORAGE_DEVICE", "ROUTER", "FIREWALL", "MANAGED_SWITCH",
  "ACCESS_POINT", "WORKSTATION", "PRINTER", "KVM", "MOBILE_DEVICE", "IOT_DEVICE", "GENERIC_NETWORK_DEVICE", "UNKNOWN",
];

export const ONLINE: Record<InfraOnlineState, { label: string; tone: Tone }> = {
  ONLINE: { label: "Online", tone: "ok" },
  OFFLINE: { label: "Offline", tone: "danger" },
  UNKNOWN: { label: "Not checked", tone: "neutral" },
};

export const CONFIDENCE: Record<ConfidenceLabel, { label: string; tone: Tone; says: string }> = {
  high: { label: "Identified", tone: "ok", says: "The device said what it is, or TRACE signed in and asked." },
  likely: { label: "Likely", tone: "accent", says: "The evidence points here, but nothing states it outright." },
  uncertain: { label: "Uncertain", tone: "warn", says: "There is some evidence, not enough to rely on." },
  unknown: { label: "Unknown", tone: "neutral", says: "Nothing TRACE saw identifies this device." },
};

/** What to call a device's kind in a list: the conclusion TRACE reached when it has one, else its category. */
export function kindOf(device: Pick<InfraDeviceSummary, "category" | "identity" | "confirmedFields">): { label: string; confidence?: ConfidenceLabel; setByPerson: boolean } {
  const setByPerson = Boolean(device.confirmedFields?.includes("category"));
  // A person's word comes first: when they set the kind, that is what is shown.
  if (setByPerson || !device.identity) return { label: KIND_LABEL[device.category] ?? device.category, setByPerson };
  return { label: device.identity.label, confidence: device.identity.confidenceLabel, setByPerson };
}

export function formatBytes(bytes: number | undefined | null): string {
  if (bytes === undefined || bytes === null || !Number.isFinite(bytes)) return "—";
  if (bytes === 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB", "PB"];
  const exponent = Math.min(Math.floor(Math.log(Math.abs(bytes)) / Math.log(1024)), units.length - 1);
  const value = bytes / 1024 ** exponent;
  return `${value >= 100 || exponent === 0 ? value.toFixed(0) : value.toFixed(1)} ${units[exponent]}`;
}

/** "3 minutes ago", "yesterday" — for when something last happened. */
export function timeAgo(iso: string | null | undefined, now = Date.now()): string {
  if (!iso) return "never";
  const seconds = Math.round((now - new Date(iso).getTime()) / 1000);
  if (!Number.isFinite(seconds)) return "—";
  if (seconds < 45) return "just now";
  const steps: [number, string][] = [[60, "minute"], [3600, "hour"], [86400, "day"], [604800, "week"], [2629800, "month"], [31557600, "year"]];
  for (let index = steps.length - 1; index >= 0; index--) {
    const [size, name] = steps[index];
    if (seconds >= size) {
      const count = Math.floor(seconds / size);
      return `${count} ${name}${count === 1 ? "" : "s"} ago`;
    }
  }
  return "just now";
}

/** Who did something, as a person would read it: "you", "a person", "an AI or MCP client", "TRACE". */
export function describeActor(actor: string, me?: string | null): string {
  if (me && actor === me) return "you";
  if (actor.startsWith("user:")) return "another person";
  if (actor === "claude-mcp") return "an AI client (shared token)";
  if (actor.startsWith("client:")) return "an API client";
  if (actor.startsWith("system")) return "TRACE";
  return actor;
}
