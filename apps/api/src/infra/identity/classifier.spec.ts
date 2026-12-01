import { classify, confidenceLabelOf } from "./classifier";
import type { Observation, ObservationSource } from "./observation";
import { describeHardwareAddress, normalizeMac } from "./oui";

const o = (source: ObservationSource, kind: string, value: string, detail?: string): Observation => ({ source, kind, value, detail });
const open = (...ports: number[]) => ports.map((port) => o("port", "open", String(port)));

describe("classify: what a device probably is, from what was observed", () => {
  it("a NAS appliance is recognized by what it says about itself — not by its network interface", () => {
    const result = classify([
      ...open(22, 139, 445, 5000, 5001),
      o("http", "title", "Synology DiskStation - nas01", "https://192.168.0.20:5001/"),
      o("mdns", "hostname", "nas01.local"),
      o("arp", "hardware-address", "00:11:32:aa:bb:cc"),
    ]);

    expect(result).toMatchObject({ category: "NAS", confidenceLabel: "high", label: "Synology NAS", hostname: "nas01.local" });
    expect(result.manufacturer).toMatchObject({ value: "Synology", confidence: 90 }); // from the product, which outranks the interface vendor
    expect(result.operatingSystem?.value).toBe("DSM");
    expect(result.roles).toEqual(expect.arrayContaining(["Shares storage over SMB", "Accepts SSH"]));
    expect(result.reasons[0]).toMatchObject({ claim: "It is a Synology NAS", because: expect.stringContaining("Synology DiskStation") });
  });

  it("a server that also shares files is a server — it is not called a NAS, and the result says why", () => {
    const result = classify([...open(22, 445, 2049), o("ssh-banner", "software", "OpenSSH_9.6p1", "SSH-2.0-OpenSSH_9.6p1 Ubuntu-3ubuntu13.5")]);

    expect(result).toMatchObject({ category: "SERVER", label: "Server (Ubuntu)" });
    expect(result.confidenceLabel).toBe("uncertain"); // an SSH banner alone is not much
    expect(result.roles).toContain("Shares storage over SMB, NFS");
    expect(result.caveats.join(" ")).toMatch(/nothing identifies it as a NAS appliance/);
  });

  it("a hardware address registered to a NAS vendor identifies an interface, never a NAS", () => {
    const result = classify([o("arp", "hardware-address", "00:11:32:aa:bb:cc")]);

    expect(result).toMatchObject({ category: "UNKNOWN", confidence: 0, confidenceLabel: "unknown", label: "Unknown device" });
    expect(result.manufacturer).toMatchObject({ value: "Synology", confidence: 40, because: expect.stringContaining("not always who made the device") });
  });

  it("a randomized hardware address gives no manufacturer, says so, and is not enough to name the device", () => {
    const result = classify([o("arp", "hardware-address", "da:a1:19:12:34:56")]);

    expect(result.category).toBe("UNKNOWN");
    expect(result.manufacturer).toBeUndefined();
    expect(result.caveats.join(" ")).toMatch(/private, randomized/);
  });

  it("a hypervisor is recognized from its own interface", () => {
    const result = classify([...open(22, 8006), o("http", "title", "pve01 - Proxmox Virtual Environment", "https://10.0.0.2:8006/"), o("ssh-banner", "software", "OpenSSH_9.2p1", "SSH-2.0-OpenSSH_9.2p1 Debian-2+deb12u3")]);

    expect(result).toMatchObject({ category: "HYPERVISOR", label: "Proxmox VE", confidenceLabel: "high" });
    expect(result.operatingSystem?.value).toBe("Proxmox VE"); // the product's own name outranks the banner's "Debian"
  });

  it("strong evidence pointing two ways lowers the confidence and says what the two ways are", () => {
    const result = classify([o("http", "title", "OpenWrt - LuCI"), o("mdns", "service", "_ipp._tcp")]);

    expect(result.category).toBe("ROUTER");
    expect(result.confidence).toBe(73);
    expect(result.caveats.join(" ")).toMatch(/points two ways: router .* and printer/);
  });

  it("a product running in a virtual machine is the product; being a guest is noted, not lost", () => {
    const result = classify([o("http", "title", "TrueNAS"), o("arp", "hardware-address", "bc:24:11:00:00:01")]);

    expect(result).toMatchObject({ category: "NAS", label: "TrueNAS" });
    expect(result.caveats.join(" ")).toMatch(/also a virtual machine/);
    expect(result.reasons.map((reason) => reason.claim)).toContain("It has a virtual network interface (Proxmox VE (QEMU/KVM))");
  });

  it("what the device says when signed in to overrules what was inferred from outside", () => {
    const result = classify([
      ...open(22),
      o("ssh-banner", "software", "OpenSSH_9.6p1", "SSH-2.0-OpenSSH_9.6p1 Ubuntu-3ubuntu13.5"),
      o("ssh-facts", "os", "Debian GNU/Linux 12 (bookworm)"),
      o("ssh-facts", "virtualization", "kvm"),
      o("ssh-facts", "manufacturer", "QEMU"),
    ]);

    expect(result).toMatchObject({ category: "VIRTUAL_MACHINE", confidenceLabel: "high", label: "Virtual machine (Debian GNU/Linux 12 (bookworm))" });
    expect(result.operatingSystem).toMatchObject({ value: "Debian GNU/Linux 12 (bookworm)", confidence: 95, because: "read from the device over SSH" });
    expect(classify([o("ssh-facts", "virtualization", "none"), o("ssh-facts", "os", "Ubuntu 24.04")]).category).toBe("PHYSICAL_SERVER");
    expect(classify([o("ssh-facts", "virtualization", "lxc")]).category).toBe("CONTAINER");
  });

  it.each([
    ["a printer", [...open(631, 9100), o("mdns", "service", "_ipp._tcp")], "PRINTER", "high"],
    ["a Windows workstation", [...open(3389, 445), o("netbios", "hostname", "DESKTOP-7Q2")], "WORKSTATION", "likely"],
    ["a gateway with UPnP", [o("gateway", "role", "default-gateway"), o("ssdp", "device-type", "urn:schemas-upnp-org:device:InternetGatewayDevice:1")], "ROUTER", "high"],
    ["a Mac", [o("mdns", "txt", "model=MacBookPro18,3", "_device-info._tcp")], "WORKSTATION", "high"],
    ["an iPhone", [o("mdns", "txt", "model=iPhone15,2", "_device-info._tcp")], "MOBILE_DEVICE", "high"],
    ["a Cast device", [o("mdns", "service", "_googlecast._tcp")], "IOT_DEVICE", "high"],
    ["a firewall", [o("tls", "certificate", "CN=pfSense-5f1a; O=pfSense webConfigurator Self-Signed Certificate")], "FIREWALL", "high"],
    ["a management controller", [o("http", "title", "iDRAC9 - Login")], "KVM", "high"],
  ] as const)("recognizes %s", (_what, observations, category, label) => {
    expect(classify(observations)).toMatchObject({ category, confidenceLabel: label });
  });

  it("says unknown — with what little it has — rather than guessing", () => {
    expect(classify([])).toMatchObject({ category: "UNKNOWN", confidence: 0, reasons: [], caveats: [] });
    const something = classify([...open(80), o("http", "title", "Welcome")]);
    expect(something).toMatchObject({ category: "UNKNOWN", label: "Unknown device", roles: ["Has a web interface on port 80"] });
    expect(something.caveats.join(" ")).toMatch(/nothing it said identifies what it is/);
  });

  it("an open port is never read as a product: 8006 answering does not make a hypervisor", () => {
    expect(classify(open(8006, 22)).category).not.toBe("HYPERVISOR");
    expect(classify(open(5000, 5001)).category).toBe("UNKNOWN");
  });

  it("keeps manufacturer, model and operating system apart, each with what it rests on", () => {
    const result = classify([o("ssdp", "manufacturer", "NETGEAR, Inc."), o("ssdp", "model", "Nighthawk R7000"), o("ssdp", "device-type", "urn:schemas-upnp-org:device:InternetGatewayDevice:1")]);

    expect(result).toMatchObject({ category: "ROUTER", manufacturer: { because: expect.any(String) }, model: { value: "Nighthawk R7000", because: "its UPnP description" } });
    expect(result.operatingSystem).toBeUndefined();
  });

  it("labels confidence in words the same way everywhere", () => {
    expect([95, 80, 79, 60, 59, 40, 39, 0].map(confidenceLabelOf)).toEqual(["high", "high", "likely", "likely", "uncertain", "uncertain", "unknown", "unknown"]);
  });
});

describe("hardware addresses", () => {
  it("normalizes the forms an address is written in, and rejects what is not one", () => {
    expect(normalizeMac("00-11-32-AA-bb-cc")).toBe("00:11:32:AA:BB:CC");
    expect(normalizeMac("0011.32aa.bbcc")).toBe("00:11:32:AA:BB:CC");
    for (const bad of ["", "00:11:32", "zz:zz:zz:zz:zz:zz", "00:00:00:00:00:00", "ff:ff:ff:ff:ff:ff"]) expect(normalizeMac(bad)).toBeUndefined();
  });

  it("reads the registry for registered prefixes, and knows a virtual or a made-up address when it sees one", () => {
    expect(describeHardwareAddress("00:11:32:aa:bb:cc")).toEqual({ mac: "00:11:32:AA:BB:CC", vendor: "Synology", randomized: false, virtual: undefined });
    expect(describeHardwareAddress("bc:24:11:00:00:01")).toMatchObject({ virtual: "Proxmox VE (QEMU/KVM)", randomized: false });
    expect(describeHardwareAddress("52:54:00:12:34:56")).toMatchObject({ virtual: "QEMU/KVM", randomized: false, vendor: undefined }); // locally administered, but a known virtual prefix
    expect(describeHardwareAddress("02:42:ac:11:00:02")).toMatchObject({ virtual: "Docker", randomized: false });
    expect(describeHardwareAddress("da:a1:19:12:34:56")).toEqual({ mac: "DA:A1:19:12:34:56", vendor: undefined, randomized: true, virtual: undefined });
    expect(describeHardwareAddress("not an address")).toBeUndefined();
  });

  it("what answered the Proxmox API as a node is a hypervisor — and a guest that names a product is that product, noted as virtual", () => {
    const node = classify([{ source: "proxmox", kind: "node", value: "pve01" }, { source: "ssh-facts", kind: "virtualization", value: "none" }, { source: "port", kind: "open", value: "22" }]);
    expect(node).toMatchObject({ category: "HYPERVISOR", label: "Proxmox VE node", confidenceLabel: "high" });
    expect(node.operatingSystem?.value).toBe("Proxmox VE");
    expect(node.caveats.join(" ")).toContain("physical hardware");

    const guest = classify([{ source: "proxmox", kind: "guest", value: "qemu", detail: "virtual machine 105 on pve01" }, { source: "proxmox", kind: "hardware-address", value: "BC:24:11:AA:BB:CC" }]);
    expect(guest).toMatchObject({ category: "VIRTUAL_MACHINE", confidenceLabel: "high" });

    const nasGuest = classify([{ source: "proxmox", kind: "guest", value: "qemu" }, { source: "http", kind: "title", value: "TrueNAS" }, { source: "port", kind: "open", value: "445" }]);
    expect(nasGuest).toMatchObject({ category: "NAS", label: "TrueNAS" });
    expect(nasGuest.caveats.join(" ")).toContain("virtual machine");
  });
});
