import type { InfraDeviceCategory } from "@prisma/client";
import type { ObservationSource } from "./observation";

/**
 * Product signatures: text a device puts on the wire about itself, and
 * what that text identifies.
 *
 * Each entry is matched against what was actually observed — a page
 * title, a `Server` header, a certificate's subject, an mDNS record, a
 * UPnP description, an SSH banner. A match is strong evidence because
 * the device said it; it is still unauthenticated, so the weight stops
 * short of certainty and a later sign-in can overrule it.
 *
 * This is data, deliberately. Recognizing another product is adding an
 * entry; nothing in the classifier names a vendor.
 */
export interface Fingerprint {
  /** What it identifies, as a person would say it. */
  product: string;
  vendor?: string;
  operatingSystem?: string;
  category: InfraDeviceCategory;
  /** 0–100: how strongly a match supports the category. */
  weight: number;
  /** Matched, case-insensitively, against the observed text of these sources. */
  match: RegExp;
  /** Which sources' text to look in. Default: every self-description (http, tls, ssdp, mdns, ssh-banner, netbios). */
  sources?: ObservationSource[];
}

const SELF_DESCRIPTION: ObservationSource[] = ["http", "tls", "ssdp", "mdns", "ssh-banner", "netbios", "reverse-dns", "ssh-facts", "proxmox"];
export const DEFAULT_FINGERPRINT_SOURCES = SELF_DESCRIPTION;

const f = (product: string, category: InfraDeviceCategory, weight: number, match: RegExp, extra: Partial<Fingerprint> = {}): Fingerprint => ({ product, category, weight, match, ...extra });

export const FINGERPRINTS: readonly Fingerprint[] = [
  // --- NAS appliances: an operating system built to be a NAS ---
  f("Synology NAS", "NAS", 92, /synology|diskstation|rackstation|\bdsm\b/, { vendor: "Synology", operatingSystem: "DSM" }),
  f("QNAP NAS", "NAS", 92, /\bqnap\b|\bqts\b|quts hero/, { vendor: "QNAP", operatingSystem: "QTS" }),
  f("TrueNAS", "NAS", 88, /truenas|freenas/, { vendor: "iXsystems", operatingSystem: "TrueNAS" }),
  f("Unraid server", "NAS", 86, /\bunraid\b/, { vendor: "Lime Technology", operatingSystem: "Unraid" }),
  f("OpenMediaVault NAS", "NAS", 86, /openmediavault/, { operatingSystem: "OpenMediaVault" }),
  f("ASUSTOR NAS", "NAS", 90, /asustor/, { vendor: "ASUSTOR", operatingSystem: "ADM" }),
  f("TerraMaster NAS", "NAS", 90, /terramaster/, { vendor: "TerraMaster", operatingSystem: "TOS" }),
  f("WD My Cloud", "NAS", 88, /my ?cloud|wdmycloud/, { vendor: "Western Digital" }),
  f("NETGEAR ReadyNAS", "NAS", 90, /readynas/, { vendor: "NETGEAR" }),
  f("Buffalo NAS", "NAS", 88, /linkstation|terastation/, { vendor: "Buffalo" }),

  // --- Hypervisors ---
  f("Proxmox VE", "HYPERVISOR", 95, /proxmox virtual environment|\bpve\b.*proxmox|proxmox ve\b/, { vendor: "Proxmox", operatingSystem: "Proxmox VE" }),
  f("Proxmox Backup Server", "SERVER", 90, /proxmox backup server/, { vendor: "Proxmox", operatingSystem: "Proxmox Backup Server" }),
  f("VMware ESXi", "HYPERVISOR", 95, /vmware esxi|vmware host client|\besxi\b/, { vendor: "VMware", operatingSystem: "ESXi" }),
  f("XCP-ng / XenServer", "HYPERVISOR", 90, /xcp-ng|xenserver|citrix hypervisor/, { operatingSystem: "XCP-ng" }),

  // --- Firewalls and routers ---
  f("pfSense", "FIREWALL", 92, /pfsense/, { vendor: "Netgate", operatingSystem: "pfSense" }),
  f("OPNsense", "FIREWALL", 92, /opnsense/, { operatingSystem: "OPNsense" }),
  f("OpenWrt router", "ROUTER", 88, /openwrt|\bluci\b/, { operatingSystem: "OpenWrt" }),
  f("DD-WRT router", "ROUTER", 88, /dd-wrt/, { operatingSystem: "DD-WRT" }),
  f("AVM FRITZ!Box", "ROUTER", 92, /fritz!?box/, { vendor: "AVM", operatingSystem: "FRITZ!OS" }),
  f("ASUS router", "ROUTER", 88, /asuswrt|asus wireless router|\brt-a[cx]\d+|\bgt-a[cx]\d+/, { vendor: "ASUS" }),
  f("MikroTik RouterOS", "ROUTER", 86, /mikrotik|routeros|webfig|rosssh/, { vendor: "MikroTik", operatingSystem: "RouterOS" }),
  f("TP-Link router", "ROUTER", 85, /tp-link.*(router|archer)|\barcher [a-z]{1,3}\d+|tplinkwifi/, { vendor: "TP-Link" }),
  f("NETGEAR router", "ROUTER", 85, /netgear.*(router|nighthawk|orbi)|routerlogin|nighthawk/, { vendor: "NETGEAR" }),
  f("Ubiquiti EdgeRouter", "ROUTER", 88, /edgeos|edgerouter/, { vendor: "Ubiquiti", operatingSystem: "EdgeOS" }),
  f("Ubiquiti UniFi gateway", "ROUTER", 80, /unifi os|dream (machine|router)|\budm\b|\budr\b|cloud gateway/, { vendor: "Ubiquiti", operatingSystem: "UniFi OS" }),
  f("Internet gateway (UPnP)", "ROUTER", 85, /internetgatewaydevice/, { sources: ["ssdp"] }),

  // --- Switches and access points ---
  f("TP-Link switch", "MANAGED_SWITCH", 85, /jetstream|\btl-sg\d+|easy smart switch/, { vendor: "TP-Link" }),
  f("NETGEAR switch", "MANAGED_SWITCH", 85, /netgear.*(switch|prosafe)|\bgs\d{3}[a-z]*\b.*netgear|netgear.*\bgs\d{3}/, { vendor: "NETGEAR" }),
  f("Ubiquiti switch", "MANAGED_SWITCH", 85, /edgeswitch|\busw-|unifi switch/, { vendor: "Ubiquiti" }),
  f("Managed switch", "MANAGED_SWITCH", 70, /managed switch|smart switch|web smart switch/),
  f("TP-Link access point", "ACCESS_POINT", 82, /\bomada\b|\beap\d{3}/, { vendor: "TP-Link" }),
  f("Ubiquiti access point", "ACCESS_POINT", 85, /unifi ap|\buap-|\bu6-|\bu7-/, { vendor: "Ubiquiti" }),
  f("Aruba access point", "ACCESS_POINT", 80, /aruba (instant|networks)/, { vendor: "Aruba" }),
  f("Wireless access point (UPnP)", "ACCESS_POINT", 85, /wlanaccesspointdevice/, { sources: ["ssdp"] }),

  // --- Out-of-band management ---
  f("Dell iDRAC", "KVM", 92, /idrac|integrated dell remote access/, { vendor: "Dell" }),
  f("HPE iLO", "KVM", 92, /integrated lights-out|\bilo \d|hpe? ilo/, { vendor: "HPE" }),
  f("Supermicro IPMI", "KVM", 85, /supermicro.*ipmi|megarac|ami bmc/, { vendor: "Supermicro" }),
  f("PiKVM", "KVM", 90, /pikvm/),

  // --- Printers ---
  f("HP printer", "PRINTER", 92, /hp (color )?(laserjet|officejet|deskjet|envy|designjet|pagewide)|hewlett-packard.*print/, { vendor: "HP" }),
  f("Brother printer", "PRINTER", 92, /brother (hl|mfc|dcp|ql|ads)-/, { vendor: "Brother" }),
  f("Epson printer", "PRINTER", 90, /epson.*(et-|wf-|xp-|ecotank|workforce|stylus)|seiko epson/, { vendor: "Epson" }),
  f("Canon printer", "PRINTER", 90, /canon.*(pixma|imageclass|imagerunner|maxify|\bmf\d+|\bts\d+)/, { vendor: "Canon" }),
  f("Printer", "PRINTER", 80, /lexmark|kyocera|xerox.*(versalink|workcentre|phaser)|ricoh.*(mp|sp|im) /),

  // --- Smart devices and media ---
  f("Philips Hue bridge", "IOT_DEVICE", 90, /philips hue|hue bridge/, { vendor: "Signify" }),
  f("Sonos speaker", "IOT_DEVICE", 88, /\bsonos\b/, { vendor: "Sonos" }),
  f("Roku", "IOT_DEVICE", 88, /\broku\b/, { vendor: "Roku" }),
  f("Shelly device", "IOT_DEVICE", 88, /\bshelly/, { vendor: "Shelly" }),
  f("Tasmota device", "IOT_DEVICE", 88, /tasmota/, { operatingSystem: "Tasmota" }),
  f("ESPHome device", "IOT_DEVICE", 85, /esphome/, { operatingSystem: "ESPHome" }),
  f("OctoPrint (3D printer host)", "IOT_DEVICE", 80, /octoprint/),
  f("Network UPS", "IOT_DEVICE", 80, /smart-ups|apc.*network management card|\bups network\b/, { vendor: "APC" }),

  // --- Servers recognizable by what they run ---
  f("Home Assistant", "SERVER", 75, /home assistant/, { operatingSystem: "Home Assistant" }),
  f("Pi-hole", "SERVER", 75, /pi-hole/),
  f("Linux server with Cockpit", "SERVER", 60, /cockpit-ws|\bcockpit\b.*(linux|login)/),
  f("Windows machine", "WORKSTATION", 65, /openssh_for_windows|microsoft-iis|microsoft-httpapi/, { vendor: "Microsoft", operatingSystem: "Windows", sources: ["ssh-banner", "http"] }),
];

/** mDNS service types that say what a device is for. */
export const MDNS_SERVICE_HINTS: Record<string, { category: InfraDeviceCategory; weight: number; says: string }> = {
  "_ipp._tcp": { category: "PRINTER", weight: 85, says: "advertises itself as a printer (IPP)" },
  "_ipps._tcp": { category: "PRINTER", weight: 85, says: "advertises itself as a printer (IPP over TLS)" },
  "_printer._tcp": { category: "PRINTER", weight: 85, says: "advertises itself as a printer (LPD)" },
  "_pdl-datastream._tcp": { category: "PRINTER", weight: 80, says: "advertises itself as a printer (raw port)" },
  "_googlecast._tcp": { category: "IOT_DEVICE", weight: 80, says: "advertises Google Cast" },
  "_airplay._tcp": { category: "IOT_DEVICE", weight: 55, says: "advertises AirPlay" },
  "_raop._tcp": { category: "IOT_DEVICE", weight: 50, says: "advertises AirPlay audio" },
  "_hap._tcp": { category: "IOT_DEVICE", weight: 80, says: "advertises itself as a HomeKit accessory" },
  "_matter._tcp": { category: "IOT_DEVICE", weight: 80, says: "advertises itself as a Matter device" },
  "_spotify-connect._tcp": { category: "IOT_DEVICE", weight: 60, says: "advertises Spotify Connect" },
  "_androidtvremote2._tcp": { category: "IOT_DEVICE", weight: 80, says: "advertises itself as an Android TV" },
  "_amzn-wplay._tcp": { category: "IOT_DEVICE", weight: 80, says: "advertises itself as an Amazon media device" },
  "_apple-mobdev2._tcp": { category: "MOBILE_DEVICE", weight: 80, says: "advertises Apple mobile device pairing" },
};

/** Ports whose answering says something about what a device does. */
export const SERVICE_PORTS: Record<number, string> = {
  22: "SSH",
  53: "DNS",
  80: "a web interface",
  139: "NetBIOS file sharing",
  443: "a web interface (HTTPS)",
  445: "SMB file sharing",
  548: "AFP file sharing",
  631: "printing (IPP)",
  2049: "NFS file sharing",
  3260: "iSCSI storage",
  3389: "Remote Desktop",
  5000: "a web interface on port 5000",
  5001: "a web interface on port 5001",
  5985: "Windows remote management",
  5986: "Windows remote management (TLS)",
  8006: "a web interface on port 8006",
  8080: "a web interface on port 8080",
  8123: "a web interface on port 8123",
  8443: "a web interface on port 8443",
  9100: "raw printing",
  32400: "Plex media server",
};

/** The ports an identification looks at. Knocked on once each; nothing
 * is sent unless the port answers and speaks first, or is HTTP(S). */
export const IDENTIFICATION_PORTS: readonly number[] = Object.keys(SERVICE_PORTS).map(Number);
export const WEB_PORTS: readonly { port: number; tls: boolean }[] = [
  { port: 80, tls: false },
  { port: 443, tls: true },
  { port: 5000, tls: false },
  { port: 5001, tls: true },
  { port: 8006, tls: true },
  { port: 8080, tls: false },
  { port: 8123, tls: false },
  { port: 8443, tls: true },
];
