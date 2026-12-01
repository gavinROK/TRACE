# 0012 — What a device is: evidence, a classification by rule, and a person's word above both

Status: **accepted** — built.

## Context

TRACE named a discovered device from two things: the manufacturer its
hardware address is registered to (a hand-written table of about forty
prefixes) and whether it was the default gateway. A NETGEAR prefix made
the device a "managed switch". A storage server was whatever its network
card suggested. It reported one category with no reason and no doubt,
and the next scan overwrote anything a person had corrected.

The operator's NAS was identified wrongly. That is the predictable
result of the method, not an unlucky case: who made a network interface
says little about what the device is, and nothing about what it does.

## Decision

**TRACE keeps what it observed, concludes from it by rule, says how sure
it is and why, and never overrides a person.**

### Evidence is stored, not just a verdict

Every observation is a row (`infra_device_evidence`): the source, what
it says something about, the value, a bounded detail, and when it was
first and last seen. The verdict is recomputed from the evidence
whenever the evidence changes, so a better rule improves every device
without looking at any of them again.

Sources, in two groups:

| Unauthenticated — anyone on the network can see or fake it | Authenticated — read after signing in |
|---|---|
| open ports (a short list) · SSH banner · web front page and its TLS certificate · mDNS · SSDP/UPnP description · NetBIOS name · reverse DNS · hardware address and its registered manufacturer · being the default gateway | the device's own facts over SSH (`identity_facts`) · a Proxmox host's inventory of its guests, and the fact of answering the Proxmox API as a node · venya's inventory (reserved) |

### The classifier is rules with weights

`classify()` is deterministic code. Each rule looks at observations and
casts a vote — a category, a weight, the observation it rests on:

- the device, signed in to and asked: **95**
- the device naming its own product on the wire (a page titled "Synology
  DiskStation", a certificate naming Proxmox): **80–95**
- what its services imply (it accepts print jobs, it is the gateway):
  **50–85**
- who made its network interface: **30–45**, and never the product

The strongest category wins. Independent sources agreeing add a little;
strong evidence pointing two ways lowers the confidence and says so.
Below 40 the answer is **Unknown** — TRACE does not guess. Confidence is
shown as high (≥80), likely (≥60), uncertain (≥40) or unknown, always
with the reasons and the caveats.

Product signatures are data (`fingerprints.ts`): recognizing another
product is adding a line.

Three distinctions the old method could not make:

- **Manufacturer, model and operating system are separate facts** from
  the category and from each other. A hardware-address manufacturer is
  shown with its caveat ("not always who made the device") and is not
  written down as the manufacturer.
- **Where a system lives is not what it is.** Virtual machine, container
  and physical hardware are the category only when nothing names a
  product. A TrueNAS virtual machine is a NAS, noted as virtual.
- **Sharing files does not make a NAS.** A server with SMB or NFS open
  is a server that shares storage; "NAS" needs an operating system built
  to be one, or the device saying so.

### A person's word stands

A name, category, manufacturer, model or operating system a person sets
is recorded as confirmed (`confirmedFields`). Discovery, re-
identification and the Proxmox inventory leave confirmed fields alone;
the computed classification is still shown beside them, so a person can
see when TRACE disagrees.

### Recognizing a device is bookkeeping, never trust

A device seen at a new address is the same device when an identifier
that belongs to one device matches: a hardware address that is not a
randomized one, or the identifier in its UPnP description. A name it
announces is enough to *suggest* it, not to merge on. On a match the
inventory follows the device — and nothing else does. Whether a
credential may be presented at the new address is the access route's
decision (ADR 0011): the host must present the identity a person
accepted. A hardware address is never a credential and never proof.

A Proxmox guest is recognized as a device TRACE already has by, in
order: its name; a hardware address the hypervisor's configuration
assigns; an address that configuration assigns; an address the guest
itself reports — the last only when the device is a bare imported
address with no credential, no route and nothing a person set. What a
guest says about itself may not take over a device that carries access;
that case is reported as a possible duplicate for a person to settle.

### What a provider calls a device has its own column

Which guest an action on a hypervisor lands on (`{ node, vmid }`) was
kept as JSON in the device's free-text notes. It is now `providerRef`,
written only by the provider's discovery and not settable through any
edit. A person's notes are theirs again, and decide nothing.

### Probes are small and unauthenticated

Identification looks only at addresses inside an authorized discovery
scope (ADR 0009) and does only this: connects to a short list of ports;
reads the SSH banner; requests the web front page (following one
redirect, to the same host only) and reads the certificate; asks the
host itself — unicast, not the multicast group — for its mDNS, SSDP and
NetBIOS names; fetches a UPnP description only from the host that
announced it. It sends no credential, guesses nothing, and does not use
SNMP (which would mean guessing a community string). Everything read is
bounded in size and time and treated as untrusted text: it is matched
against signatures and stored, never executed, never shown to a model as
instruction.

### Storage is read, not inferred

Once signed in, `storage_overview` reports what the system itself says:
its disks (size, model, whether they spin) with each disk's own SMART
verdict, ZFS pools and md arrays with their state, mounted filesystems
with their use, and what is shared over NFS and SMB. It is one fixed,
read-only command. A disk's health is `passed`, `failed` or `unknown`,
and unknown is an answer: where the verdict could not be read — no
permission for SMART data, a tool not installed — the reading says so
in `undetermined` rather than reporting the disk as healthy. Btrfs and
LVM are not read as pools yet. TRACE performs no repair, formatting or
storage change.

## Discovery from inside a container

In a container TRACE sees hosts that answer but no hardware addresses:
there is no neighbour table to read through the platform's NAT. Options
considered:

| Option | Verdict |
|---|---|
| **Ask enrolled devices** — a scan asks up to three devices TRACE already signs in to for their neighbour tables (`neighbor_table`, fixed and read-only) | **Built.** No new privilege; TRACE learns what machines already on the network have seen. Limited to hosts those machines have talked to recently — a router or the hypervisor sees most. |
| **Hypervisor inventory** — the Proxmox API gives each guest's configured hardware address and addresses | **Built.** Authoritative for guests. |
| **Host networking** for the API container (`network_mode: host`) | **Rejected as the default.** It hands the whole application the host's network — every interface and every local service — to make one feature simpler. Possible later as an explicit, documented override. |
| **A separate collector** — a small process on the network (or host-networked container) that only observes and reports to TRACE over an authenticated channel | **Deferred — the right next step** for networks with nothing enrolled yet. It keeps privilege out of the application. Recorded as D-23. |
| **Router-derived inventory** (DHCP leases, the router's ARP table through its API) | **Deferred.** Per-vendor; an OpenWrt-style router enrolled over SSH already contributes through `neighbor_table`. |
| **Passive listening** (mDNS/SSDP multicast, DHCP) | **Not possible** from a bridged container; belongs to the collector. |

## Consequences

- A scan takes longer: each host found is looked at (eight at a time,
  each bounded to a few seconds).
- More devices are reported as Unknown than before. That is the honest
  answer where the old one was a confident guess.
- Unauthenticated evidence can be faked by a device on the network. It
  can make a device *look* like something; it cannot obtain a credential
  (routes and accepted identities decide that) and cannot override what
  a person confirmed or what an authenticated read says.
- The signature list needs upkeep, and is the natural place for
  community contributions.
- Scans by an agent now cause read-only neighbour-table reads on up to
  three enrolled devices. They are in the fixed diagnostic catalog an
  agent may already run, and each is audited.

## Alternatives rejected

- **Ask a language model what the device is.** Not reproducible, not
  explainable, and it would put text a device chose in front of a model.
- **A proprietary manufacturer database.** The IEEE registry is public
  and a maintained package (`oui-data`, BSD-2-Clause) tracks it.
- **nmap OS and service detection as the classifier.** Needs raw
  sockets (privilege), is slow, and still reports a guess without the
  evidence. nmap stays optional, for finding hosts.
- **Merge devices on a matching name.** Names collide; a merge on a name
  joins two machines' histories.
- **Keep one "category" and overwrite it on every scan.** That is what
  discarded the operator's corrections.

## How it is verified

- **Unit:** the classifier (conflicting evidence, randomized addresses,
  virtual prefixes, a NAS in a virtual machine, a file server that is
  not a NAS, unknown devices); the parsers for identity facts, storage
  and neighbour tables; recognition by hardware address and by Proxmox
  inventory, including the case where a guest's word must not take over
  an enrolled device; confirmed fields surviving every path.
- **Real protocol (local sockets):** each probe against a real server on
  loopback — SSH banner, HTTP and TLS with redirects, mDNS, SSDP,
  NetBIOS — including hostile responses (oversized, slow, redirecting
  elsewhere).
- **Integration (PostgreSQL + sshd):** identity facts read over a real
  SSH session after sign-in; a person's correction outlasting later
  looks; the `providerRef` migration moving references and leaving a
  person's notes alone (checked against PostgreSQL directly).
- **Not verified:** against the operator's real devices. The NAS that
  prompted this has not been re-identified live; nor has the Proxmox
  guest detail been read from a real Proxmox host.
