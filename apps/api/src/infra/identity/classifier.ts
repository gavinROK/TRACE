import type { InfraDeviceCategory } from "@prisma/client";
import { DEFAULT_FINGERPRINT_SOURCES, FINGERPRINTS, MDNS_SERVICE_HINTS, SERVICE_PORTS } from "./fingerprints";
import { AUTHENTICATED_SOURCES, CATEGORY_LABEL, type Attribute, type Classification, type ConfidenceLabel, type Observation, type ObservationSource } from "./observation";
import { describeHardwareAddress } from "./oui";

/**
 * What a device probably is, from what was observed — by rule.
 *
 * No model is consulted and nothing is assumed. Each rule looks at
 * observations and casts a vote: a category, a weight, and the
 * observation it rests on. The category with the strongest support
 * wins; independent sources agreeing raise the confidence a little,
 * strong evidence pointing two ways lowers it and says so; and when
 * nothing reaches the bar the answer is "unknown", not a guess.
 *
 * Weights, roughly: the device signed in to and asked (95) > the device
 * naming its own product on the wire (80–95) > what its services imply
 * (50–85) > who made its network interface (30–45).
 *
 * Manufacturer, model and operating system are kept apart from the
 * category and from each other — a Realtek interface in a Synology NAS
 * running DSM is three facts, not one.
 */

const UNKNOWN_BELOW = 40;

interface Vote {
  category: InfraDeviceCategory;
  weight: number;
  claim: string;
  because: string;
  source: ObservationSource;
}

export function confidenceLabelOf(confidence: number): ConfidenceLabel {
  if (confidence >= 80) return "high";
  if (confidence >= 60) return "likely";
  if (confidence >= UNKNOWN_BELOW) return "uncertain";
  return "unknown";
}

export function classify(observations: readonly Observation[]): Classification {
  const votes: Vote[] = [];
  const caveats: string[] = [];
  const manufacturer: Attribute[] = [];
  const model: Attribute[] = [];
  const operatingSystem: Attribute[] = [];
  let productLabel: { label: string; weight: number } | undefined;

  const of = (source: ObservationSource, kind?: string) => observations.filter((o) => o.source === source && (kind === undefined || o.kind === kind));
  const ports = new Set(of("port", "open").map((o) => Number(o.value)));
  const mdnsServices = new Set(of("mdns", "service").map((o) => o.value.toLowerCase()));
  const textOf = (sources: readonly ObservationSource[]) =>
    observations
      .filter((o) => sources.includes(o.source) && o.kind !== "open")
      .map((o) => `${o.value} ${o.detail ?? ""}`)
      .join("\n")
      .toLowerCase();

  // 1. The device naming its own product.
  for (const fingerprint of FINGERPRINTS) {
    const sources = fingerprint.sources ?? DEFAULT_FINGERPRINT_SOURCES;
    const hit = observations.find((o) => sources.includes(o.source) && o.kind !== "open" && fingerprint.match.test(`${o.value} ${o.detail ?? ""}`.toLowerCase()));
    if (!hit) continue;
    const authenticated = AUTHENTICATED_SOURCES.has(hit.source);
    const weight = authenticated ? Math.max(fingerprint.weight, 95) : fingerprint.weight;
    const because = `${describeSource(hit)}: "${brief(hit.value)}"`;
    votes.push({ category: fingerprint.category, weight, claim: `It is a ${fingerprint.product}`, because, source: hit.source });
    if (!productLabel || weight > productLabel.weight) productLabel = { label: fingerprint.product, weight };
    if (fingerprint.vendor) manufacturer.push({ value: fingerprint.vendor, confidence: Math.min(weight, 90), because });
    if (fingerprint.operatingSystem) operatingSystem.push({ value: fingerprint.operatingSystem, confidence: Math.min(weight, 90), because });
  }

  // 2. What it advertises about its purpose.
  for (const service of mdnsServices) {
    const hint = MDNS_SERVICE_HINTS[service];
    if (hint) votes.push({ category: hint.category, weight: hint.weight, claim: `It ${hint.says}`, because: `mDNS service ${service}`, source: "mdns" });
  }
  for (const record of of("mdns", "txt")) {
    const appleModel = /^model=(macbook\w*|imac\w*|macmini|mac\d|macpro|macstudio|iphone|ipad|appletv|audioaccessory)\s*,?/i.exec(record.value);
    if (!appleModel) continue;
    const name = appleModel[1].toLowerCase();
    const category: InfraDeviceCategory = /iphone|ipad/.test(name) ? "MOBILE_DEVICE" : /appletv|audioaccessory/.test(name) ? "IOT_DEVICE" : "WORKSTATION";
    votes.push({ category, weight: 88, claim: `It reports its model as ${record.value.slice(6)}`, because: "mDNS device information", source: "mdns" });
    manufacturer.push({ value: "Apple", confidence: 88, because: "mDNS device information" });
    model.push({ value: record.value.slice(6), confidence: 85, because: "mDNS device information" });
  }
  if (ports.has(9100) || ports.has(631)) {
    votes.push({ category: "PRINTER", weight: ports.has(9100) && ports.has(631) ? 75 : 60, claim: "It accepts print jobs", because: `port ${[9100, 631].filter((p) => ports.has(p)).join(" and ")} answers`, source: "port" });
  }
  if (of("gateway", "role").length > 0) {
    votes.push({ category: "ROUTER", weight: 70, claim: "It is this network's default gateway", because: "TRACE's own route to other networks goes through it", source: "gateway" });
  }

  // 3. UPnP self-description (manufacturer and model are stated outright).
  for (const o of of("ssdp", "manufacturer")) manufacturer.push({ value: o.value, confidence: 80, because: "its UPnP description" });
  for (const o of of("ssdp", "model")) model.push({ value: o.value, confidence: 80, because: "its UPnP description" });
  if (/mediarenderer|mediaserver/i.test(textOf(["ssdp"]))) {
    votes.push({ category: "IOT_DEVICE", weight: 60, claim: "It is a media device", because: "its UPnP device type", source: "ssdp" });
  }

  // 4. Hardware addresses: who made the interface, and what kind of interface it is.
  const addresses = [...of("arp", "hardware-address"), ...of("netbios", "hardware-address"), ...of("ssh-facts", "hardware-address"), ...of("proxmox", "hardware-address")]
    .map((o) => describeHardwareAddress(o.value))
    .filter((address): address is NonNullable<typeof address> => Boolean(address));
  const seen = new Set<string>();
  for (const address of addresses) {
    if (seen.has(address.mac)) continue;
    seen.add(address.mac);
    if (address.virtual) {
      const container = /docker/i.test(address.virtual);
      votes.push({ category: container ? "CONTAINER" : "VIRTUAL_MACHINE", weight: 78, claim: `It has a virtual network interface (${address.virtual})`, because: `hardware address ${address.mac}`, source: "oui" });
    } else if (address.randomized) {
      caveats.push(`Its hardware address (${address.mac}) is a private, randomized one: the manufacturer cannot be read from it, and it may change.`);
      votes.push({ category: "MOBILE_DEVICE", weight: 35, claim: "It uses a private (randomized) hardware address, as phones, tablets and laptops do", because: `hardware address ${address.mac}`, source: "oui" });
    } else if (address.vendor) {
      manufacturer.push({ value: address.vendor, confidence: 40, because: `its network interface is registered to ${address.vendor} — which is not always who made the device` });
      if (/raspberry pi/i.test(address.vendor)) {
        votes.push({ category: "SERVER", weight: 55, claim: "It is a Raspberry Pi", because: `hardware address ${address.mac}`, source: "oui" });
        model.push({ value: "Raspberry Pi", confidence: 60, because: "its hardware address prefix" });
      }
    }
  }

  // 5. What the SSH server says about the system under it.
  for (const o of of("ssh-banner", "software")) {
    const banner = `${o.value} ${o.detail ?? ""}`;
    const system = /ubuntu|debian|raspbian|freebsd|openbsd|netbsd|alpine|fedora|centos|red hat|rocky|almalinux|suse/i.exec(banner)?.[0];
    if (system) operatingSystem.push({ value: titleCase(system), confidence: 60, because: `its SSH banner ("${brief(o.detail ?? o.value)}")` });
    if (/dropbear/i.test(banner)) caveats.push("Its SSH server is Dropbear, which is common on routers and other embedded devices.");
    const embedded = /dropbear/i.test(banner);
    votes.push({ category: "SERVER", weight: embedded ? 40 : system ? 55 : 45, claim: "It accepts SSH", because: `its SSH banner ("${brief(o.detail ?? o.value)}")`, source: "ssh-banner" });
  }
  if (of("netbios", "hostname").length > 0 && (ports.has(3389) || ports.has(5985)) && !ports.has(22)) {
    votes.push({ category: "WORKSTATION", weight: 60, claim: "It looks like a Windows machine", because: "a NetBIOS name with Remote Desktop or Windows remote management answering", source: "netbios" });
    operatingSystem.push({ value: "Windows", confidence: 55, because: "its NetBIOS name and Windows management ports" });
  }

  // 6. What the device said when TRACE signed in and asked. This overrules inference.
  for (const o of observations.filter((candidate) => AUTHENTICATED_SOURCES.has(candidate.source))) {
    const because = o.source === "ssh-facts" ? "read from the device over SSH" : o.source === "proxmox" ? "reported by its Proxmox host" : "reported by venya";
    if (o.kind === "os") operatingSystem.push({ value: o.value, confidence: 95, because });
    if (o.kind === "manufacturer") manufacturer.push({ value: o.value, confidence: 92, because });
    if (o.kind === "model") model.push({ value: o.value, confidence: 92, because });
    if (o.kind === "virtualization") {
      const kind = o.value.toLowerCase();
      if (kind === "none") votes.push({ category: "PHYSICAL_SERVER", weight: 90, claim: "It runs on physical hardware", because, source: o.source });
      else if (/lxc|docker|podman|container|openvz|systemd-nspawn/.test(kind)) votes.push({ category: "CONTAINER", weight: 95, claim: `It is a container (${o.value})`, because, source: o.source });
      else votes.push({ category: "VIRTUAL_MACHINE", weight: 95, claim: `It is a virtual machine (${o.value})`, because, source: o.source });
    }
    if (o.kind === "node" && o.source === "proxmox") {
      // It answered the Proxmox API as one of its nodes: that is what a hypervisor is.
      votes.push({ category: "HYPERVISOR", weight: 96, claim: "It is a Proxmox VE node", because: `it answers the Proxmox API as node ${o.value}`, source: o.source });
      operatingSystem.push({ value: "Proxmox VE", confidence: 90, because: "it answers the Proxmox API" });
      if (!productLabel || productLabel.weight < 96) productLabel = { label: "Proxmox VE node", weight: 96 };
    }
    if (o.kind === "guest") votes.push({ category: /lxc/i.test(o.value) ? "CONTAINER" : "VIRTUAL_MACHINE", weight: 96, claim: `It is a Proxmox guest (${o.value})`, because, source: o.source });
    if (o.kind === "chassis" && /laptop|desktop|notebook|all-in-one/i.test(o.value)) votes.push({ category: "WORKSTATION", weight: 85, claim: `Its chassis is a ${o.value}`, because, source: o.source });
  }

  // --- Decide ---
  const byCategory = new Map<InfraDeviceCategory, { score: number; best: Vote; sources: Set<ObservationSource> }>();
  for (const vote of votes) {
    const entry = byCategory.get(vote.category);
    if (!entry) byCategory.set(vote.category, { score: vote.weight, best: vote, sources: new Set([vote.source]) });
    else {
      if (vote.weight > entry.best.weight) entry.best = vote;
      entry.sources.add(vote.source);
      // Independent sources agreeing is worth a little; it never turns weak evidence into strong.
      entry.score = Math.min(99, entry.best.weight + 5 * (entry.sources.size - 1));
    }
  }
  const ranked = [...byCategory.entries()].sort((a, b) => b[1].score - a[1].score);
  let [category, confidence]: [InfraDeviceCategory, number] = ranked[0] ? [ranked[0][0], ranked[0][1].score] : ["UNKNOWN", 0];

  // Being a virtual machine, a container or physical hardware says where a system lives,
  // not what it is for. It is the category only when nothing names a product; when
  // something does, the product wins and the hosting is noted rather than lost — and
  // the two are never treated as evidence pointing two ways.
  const hosting = new Set<InfraDeviceCategory>(["VIRTUAL_MACHINE", "CONTAINER", "PHYSICAL_SERVER"]);
  const hostedAs = ranked.find(([candidate]) => hosting.has(candidate));
  const product = ranked.find(([candidate, entry]) => !hosting.has(candidate) && candidate !== "SERVER" && entry.best.weight >= 80);
  if (hosting.has(category) && product) [category, confidence] = [product[0], product[1].score];
  if (hostedAs && !hosting.has(category) && category !== "SERVER") {
    caveats.push(`It is also ${hostedAs[0] === "PHYSICAL_SERVER" ? "physical hardware" : `a ${CATEGORY_LABEL[hostedAs[0]].toLowerCase()}`}: ${hostedAs[1].best.because}.`);
  }
  const rival = ranked.find(([candidate]) => candidate !== category && !hosting.has(candidate) && !(candidate === "SERVER" && hosting.has(category)));
  const topEntry = byCategory.get(category);
  if (rival && topEntry && !hosting.has(category) && rival[1].score >= confidence - 10 && rival[1].score >= UNKNOWN_BELOW) {
    caveats.push(`The evidence points two ways: ${CATEGORY_LABEL[category].toLowerCase()} (${topEntry.best.because}) and ${CATEGORY_LABEL[rival[0]].toLowerCase()} (${rival[1].best.because}).`);
    confidence = Math.max(UNKNOWN_BELOW, confidence - 15);
  }
  if (confidence < UNKNOWN_BELOW) category = "UNKNOWN";

  // --- What it does ---
  const sharing = [
    ports.has(445) || mdnsServices.has("_smb._tcp") ? "SMB" : "",
    ports.has(2049) || mdnsServices.has("_nfs._tcp") ? "NFS" : "",
    ports.has(548) || mdnsServices.has("_afpovertcp._tcp") ? "AFP" : "",
    ports.has(3260) ? "iSCSI" : "",
  ].filter(Boolean);
  const roles: string[] = [];
  if (sharing.length > 0) roles.push(`Shares storage over ${sharing.join(", ")}`);
  const web = [...ports].filter((port) => /web interface/.test(SERVICE_PORTS[port] ?? "")).sort((a, b) => a - b);
  if (web.length > 0) roles.push(`Has a web interface on port ${web.join(", ")}`);
  for (const [port, says] of [[22, "Accepts SSH"], [3389, "Accepts Remote Desktop"], [53, "Answers DNS"], [32400, "Runs Plex"]] as const) if (ports.has(port)) roles.push(says);
  if (sharing.length > 0 && category !== "NAS" && category !== "UNKNOWN" && category !== "STORAGE_DEVICE") {
    caveats.push("It shares storage over the network, but nothing identifies it as a NAS appliance: it is treated as what it otherwise appears to be, with file sharing as one of the things it does.");
  }

  const best = (candidates: Attribute[]): Attribute | undefined => [...candidates].sort((a, b) => b.confidence - a.confidence)[0];
  const system = best(operatingSystem);
  const hostname = [...of("mdns", "hostname"), ...of("ssh-facts", "hostname"), ...of("netbios", "hostname"), ...of("reverse-dns", "hostname")][0]?.value;
  const reasons = [...votes].sort((a, b) => b.weight - a.weight).map(({ claim, because, weight }) => ({ claim, because, weight }));

  let label: string;
  if (category === "UNKNOWN") label = CATEGORY_LABEL.UNKNOWN;
  else if (productLabel && byCategory.get(category)?.best.claim === `It is a ${productLabel.label}`) label = productLabel.label;
  else label = system && (category === "SERVER" || category === "PHYSICAL_SERVER" || category === "VIRTUAL_MACHINE" || category === "CONTAINER" || category === "WORKSTATION") ? `${CATEGORY_LABEL[category]} (${system.value})` : CATEGORY_LABEL[category];
  if (category === "UNKNOWN" && observations.length > 0 && reasons.length === 0) caveats.push("Something answers at this address, but nothing it said identifies what it is.");

  return { category, confidence, confidenceLabel: confidenceLabelOf(confidence), label, hostname, manufacturer: best(manufacturer), model: best(model), operatingSystem: system, roles, reasons, caveats };
}

function describeSource(o: Observation): string {
  switch (o.source) {
    case "http":
      return o.kind === "title" ? `its web page${o.detail ? ` (${o.detail})` : ""} is titled` : o.kind === "server" ? "its web server identifies as" : "its web interface says";
    case "tls":
      return "its TLS certificate names";
    case "ssdp":
      return "its UPnP description says";
    case "mdns":
      return "it announces over mDNS";
    case "ssh-banner":
      return "its SSH banner is";
    case "netbios":
      return "its NetBIOS name is";
    case "reverse-dns":
      return "its DNS name is";
    case "ssh-facts":
      return "read from the device over SSH";
    case "proxmox":
      return "reported by its Proxmox host";
    default:
      return o.source;
  }
}

function brief(value: string): string {
  const oneLine = value.replace(/\s+/g, " ").trim();
  return oneLine.length > 80 ? `${oneLine.slice(0, 77)}…` : oneLine;
}

function titleCase(value: string): string {
  return value.replace(/\b[a-z]/g, (letter) => letter.toUpperCase()).replace("Freebsd", "FreeBSD").replace("Openbsd", "OpenBSD").replace("Netbsd", "NetBSD").replace("Centos", "CentOS").replace("Almalinux", "AlmaLinux").replace("Suse", "SUSE");
}
