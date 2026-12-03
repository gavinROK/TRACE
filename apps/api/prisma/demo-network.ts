import type { InfraDeviceCategory, InfraManagementProtocol, InfraOnlineState } from "@prisma/client";
import type { Observation } from "../src/infra/identity/observation";

/**
 * The demonstration network: invented devices, and only what discovery
 * would have observed about each. See seed-demo.ts for what this is for
 * and why the addresses are from 192.0.2.0/24.
 */
export interface DemoDevice {
  name: string;
  address: string;
  online: InfraOnlineState;
  protocols?: InfraManagementProtocol[];
  parent?: string;
  /** What a person drew this device as plugged into on the map. Discovery establishes no such thing. */
  uplink?: string;
  /** Set when a person, not discovery, said what kind of device this is. */
  setByPerson?: { category: InfraDeviceCategory };
  observed: Observation[];
}

const port = (...numbers: number[]): Observation[] => numbers.map((number) => ({ source: "port", kind: "open", value: String(number) }));

export const DEMO_DEVICES: DemoDevice[] = [
  {
    name: "gateway",
    address: "192.0.2.1",
    online: "ONLINE",
    observed: [{ source: "gateway", kind: "role", value: "default-gateway" }, { source: "ssdp", kind: "manufacturer", value: "Example Networks" }, { source: "ssdp", kind: "model", value: "ER-4 Router" }, ...port(53, 80, 443)],
  },
  {
    name: "core-switch",
    uplink: "gateway",
    address: "192.0.2.2",
    online: "ONLINE",
    // Nothing it answers with says what it is. A person looked at it and said so.
    setByPerson: { category: "MANAGED_SWITCH" },
    observed: [...port(80, 443)],
  },
  {
    name: "pve1",
    uplink: "core-switch",
    address: "192.0.2.10",
    online: "ONLINE",
    protocols: ["PROXMOX_API", "SSH"],
    observed: [
      { source: "http", kind: "title", value: "pve1 - Proxmox Virtual Environment" },
      { source: "ssh-banner", kind: "software", value: "OpenSSH_9.2p1", detail: "SSH-2.0-OpenSSH_9.2p1 Debian-2+deb12u3" },
      ...port(22, 8006),
    ],
  },
  {
    name: "web-1",
    address: "192.0.2.21",
    online: "ONLINE",
    protocols: ["SSH"],
    parent: "pve1",
    observed: [
      { source: "arp", kind: "hardware-address", value: "BC:24:11:2A:5E:01" },
      { source: "ssh-banner", kind: "software", value: "OpenSSH_9.2p1", detail: "SSH-2.0-OpenSSH_9.2p1 Debian-2+deb12u3" },
      { source: "http", kind: "server", value: "nginx" },
      ...port(22, 80, 443),
    ],
  },
  {
    name: "db-1",
    address: "192.0.2.22",
    online: "OFFLINE",
    protocols: ["SSH"],
    parent: "pve1",
    observed: [{ source: "arp", kind: "hardware-address", value: "BC:24:11:7C:90:02" }, { source: "ssh-banner", kind: "software", value: "OpenSSH_9.2p1", detail: "SSH-2.0-OpenSSH_9.2p1 Debian-2+deb12u3" }, ...port(22, 5432)],
  },
  {
    // A server that shares storage — which does not make it a NAS appliance.
    name: "tank",
    uplink: "core-switch",
    address: "192.0.2.30",
    online: "ONLINE",
    protocols: ["SSH"],
    observed: [
      { source: "ssh-banner", kind: "software", value: "OpenSSH_9.6p1", detail: "SSH-2.0-OpenSSH_9.6p1 Ubuntu-3ubuntu13.5" },
      { source: "mdns", kind: "hostname", value: "tank.local" },
      { source: "mdns", kind: "service", value: "_smb._tcp" },
      ...port(22, 445, 2049),
    ],
  },
  {
    name: "diskstation",
    uplink: "core-switch",
    address: "192.0.2.31",
    online: "ONLINE",
    observed: [{ source: "http", kind: "title", value: "Synology DiskStation - diskstation" }, { source: "mdns", kind: "hostname", value: "diskstation.local" }, { source: "mdns", kind: "service", value: "_smb._tcp" }, ...port(445, 5000, 5001)],
  },
  {
    name: "office-printer",
    uplink: "core-switch",
    address: "192.0.2.40",
    online: "ONLINE",
    observed: [{ source: "mdns", kind: "service", value: "_ipp._tcp" }, { source: "mdns", kind: "hostname", value: "office-printer.local" }, ...port(80, 631, 9100)],
  },
  {
    // Seen on the network; says nothing about itself.
    name: "192.0.2.57",
    address: "192.0.2.57",
    online: "UNKNOWN",
    observed: [{ source: "arp", kind: "hardware-address", value: "24:0A:C4:3B:11:57" }],
  },
];
