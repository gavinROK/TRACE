# Known limitations

What TRACE does not do, or does not do well, as of 0.13.0.

## What has and has not been verified

| Claim | How it was established |
|---|---|
| The API's logic | Unit tests, with the database mocked |
| Commands, credentials, host identity, approvals, roles | The real API against a real PostgreSQL and a real OpenSSH server |
| Install, HTTPS, backup, restore, upgrade | The real containers, installed by the operator script on one machine |
| The interface's behaviour | Component tests in a simulated browser; a walk-through in a real browser against a real API and database |
| Discovery and identification | Unit tests of the rules, and a demonstration network that is data, not machines |
| Proxmox | Verified earlier against one real Proxmox VE host; the guest-detail reading added since is tested against recorded responses only |
| venya | A contract suite against venya's own test server; not against a production venya |
| Connecting an MCP client | The documented command run as written against the real API and against the real containers, read through by a scripted MCP client; and one real Claude Desktop on one Mac, reading (environments, devices, topology, health, alerts, guest inventory, capabilities). Not yet run: a proposal made from the Claude application and approved in TRACE; Claude Code; Windows |
| Security keys (WebAuthn) | Unit tests; never with a physical key |

Nothing in this release has been verified on a production network. It
has not been run at scale, and it has not been reviewed by anyone
outside the project.

## Identification

- What a device *is* comes from what it says about itself and what
  answers on it. A device that says nothing stays "Unknown"; a device
  that lies is believed to the extent of the evidence it forges, which
  is why nothing identification concludes is ever used as a reason to
  trust a device.
- A manufacturer read from a hardware address says who made the network
  interface, not what the device is, and is shown that way.
- SNMP, LLDP/CDP neighbours and DHCP leases are not read.
- Discovery sees only the networks the TRACE server is attached to, and
  only the ranges an operator authorized.

## Storage

- Read on request, over SSH, from Linux hosts: disks and their SMART
  verdict, ZFS pools, md arrays, mounted filesystems, NFS and SMB
  shares. Btrfs, LVM, hardware RAID controllers and vendor NAS systems
  that do not allow SSH are not read.
- Where a disk's own verdict cannot be read, it is reported as "not
  determined" — never as healthy.
- Nothing is kept between readings, so nothing notices a verdict
  changing. TRACE never repairs, rebuilds or reformats anything.

## Access and accounts

- Access is per environment: someone who may run commands in an
  environment may run them on every device in it.
- There is no way to recover an account whose password is lost; an
  owner must remove and re-invite the person.
- TRACE sends no mail. An invitation is a link the inviter passes on.
- Sign-in attempts are limited per address in memory: restarting the
  API forgets them, and more than one API process would not share them.
- No single sign-on.

## Connecting MCP clients

- The computer that runs the client needs Node.js 18 or newer. The
  installer finds it; it does not install it. A Claude Desktop extension
  (`.mcpb`), which would remove that requirement, is not built.
- The one-command installer is for macOS and Linux. On Windows the
  bridge is connected by hand (documented), and that path has not been
  run on Windows.
- Only Claude Desktop and Claude Code are set up automatically. Any
  other MCP client is given the entry to add itself.
- A connection's token is a bearer token in a file readable by the user
  it belongs to. Anything running as that user can use it — which is why
  a connection is read-only by default, limited to chosen environments,
  expires, and can be revoked.
- Access is not renewed automatically. After 90 days the client is told
  its access expired, and a person connects again.
- Revoking a connection does not remove its entry from the client's
  configuration; the entry stays and reports that it was revoked.
- An install upgraded from before 0.11 keeps honouring the old shared
  token until `TRACE_MCP_SHARED_TOKEN=off` is set.
- TRACE does not serve MCP over HTTP itself, so Claude's remote
  ("custom") connectors cannot be pointed at it. Those connect from
  Anthropic's servers, which cannot reach a private install anyway.
- The digest the installer checks the bridge against comes from the same
  server as the bridge. It detects a damaged download, not a compromised
  server.

## Interface

- Dark theme only. Not designed for a phone.
- No interface for security keys.
- The only connections TRACE establishes itself are a hypervisor and
  its guests. It does not read LLDP, CDP, switch tables or routes, so
  how devices are wired is whatever a person draws on the map — shown as
  drawn by a person, and not checked.
- One layout per environment, shared by everyone: two people arranging
  the map at once see each other's moves when the map is next read.
  Which branches are folded is not remembered. Moving a device needs a
  pointer; connecting devices does not.
- A device with two uplinks has one place in the tree and a second line.
- A device's page cannot be linked to directly.
- An environment cannot be renamed or removed from the interface.
- The topology groups devices by the first three numbers of their
  address, as a stand-in for "the same network". TRACE does not know
  the real subnets or VLANs, so a network that is larger, smaller or
  split differently is drawn as that guess. IPv6-only devices share one
  group. A large network still needs zooming.

## Operation

- One server, one database. No high availability.
- One key encrypts every stored credential; rotating it is a manual
  procedure.
- Upgrades between pre-1.0 versions can require steps: see
  `docs/UPGRADING.md`.
