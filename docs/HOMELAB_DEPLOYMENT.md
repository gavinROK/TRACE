# Deploying TRACE on the homelab — one procedure

**Status: not done.** TRACE has been installed and exercised in
containers on a development Mac. It has not been installed on the
homelab, and nothing below has been run there. This is the procedure for
doing it, written so the steps that need a person happen together, once.

The general operator guide is `deploy/README.md`; this adds the order of
operations and the points where a person has to be present.

## What needs a person, and why it cannot be automated

| # | Step | Why a person |
|---|---|---|
| A | Choose the host and give it Docker | Physical/hypervisor access |
| B | Decide which networks TRACE may look at | Authorizing a network to be scanned is the owner's decision |
| C | Trust the local certificate authority on the machines you browse from | Trusting a root certificate is a decision per machine |
| D | Create the first account, and enroll the security key | A password nobody else sees; a key that must be touched |
| E | For each device: look at the identity it presents and accept it | TRACE presents nothing to a host nobody accepted (ADR 0011) |
| F | For each device: enter its credential | Only the owner has it; TRACE never guesses one |
| G | Proxmox: create an API token with read-only rights | Done in Proxmox's own interface |

Steps A–D are one sitting of about fifteen minutes. E–G are per device
and can be done at any time afterwards, from the Attention page.

## Before starting

1. **Pick where it runs.** A small VM or container host on the Proxmox
   machine is the natural place: 2 vCPU, 2 GB RAM, 10 GB disk, Docker
   with the Compose plugin. Not on the NAS — TRACE should not depend on
   the storage it is asked to report on. Other workloads on the host are
   not touched: TRACE runs under its own Compose project name and
   publishes one port.
2. **Give it a name** you will keep, e.g. `trace.home.arpa`, and make
   that name resolve on your network. The certificate and any security
   key are bound to it; changing it later means enrolling keys again.
3. **Know your networks.** Write down the range(s) the devices are on,
   e.g. `192.168.0.0/24`.

## The sitting (A–D)

```sh
git clone <the repository> && cd TRACE
./deploy/trace init
```

Edit `deploy/.env`:

```
TRACE_HOSTNAME=trace.home.arpa
TRACE_BIND=0.0.0.0
TRACE_DISCOVERY_SCOPES=192.168.0.0/24        # (B) only what you list is ever looked at
```

```sh
./deploy/trace up                              # builds, migrates, starts, waits until healthy
./deploy/trace ca trace-local-ca.crt           # (C) the CA's public root certificate
```

- **(C)** Import `trace-local-ca.crt` as a trusted root on each machine
  you will browse from (`deploy/README.md` → HTTPS says where, per
  system). Check the browser shows no warning before going on — do not
  click through a certificate warning to get to a sign-in page.
- **(D)** Open `https://trace.home.arpa:8443`. Create the first account.
  A security key is enrolled through the API today; there is no screen
  for it yet (see `docs/KNOWN_LIMITATIONS.md`).
- Take a first backup and copy it off the host: `./deploy/trace backup`.
  Keep `deploy/secrets/` somewhere separate — without the master key a
  backup's stored credentials cannot be read, by design.

## Bringing devices in (E–G)

1. **Infrastructure → Discover.** Scans the authorized range for what
   answers. Nothing is signed in to. Review what was found; add what you
   want. A device that drops every connection is not seen — add it by
   hand.
2. **Attention** lists what each device needs next. For a machine
   reached over SSH:
   - **(E)** *Show who answers* — compare the host key shown with the
     one on the machine itself
     (`awk '{print $2}' /etc/ssh/ssh_host_ed25519_key.pub`) and accept
     it only if they match.
   - **(F)** Enter a credential. Prefer a key over a password, and an
     account made for TRACE over your own.
3. **(G) Proxmox.** In Proxmox: Datacenter → Permissions → API Tokens,
   create a token for a user with the `PVEAuditor` role (read-only).
   Enter it when Attention asks for the hypervisor's credential. Guests
   are then recognized rather than duplicated.
4. **The NAS.** Earlier, TRACE identified it wrongly. Identification was
   rebuilt since (ADR 0012) but **has not been re-run against the real
   device.** After discovery, open it and read *What it is*: the
   conclusion, how sure TRACE is, and the observations underneath. If it
   is wrong, set the kind yourself under the device's Settings — that
   stands, and discovery will not overwrite it — and keep the evidence
   list: it says exactly which rule to fix. If SSH is available on it,
   the Storage tab reads its disks' own health verdicts; a failing disk
   and a wrong classification are separate questions and are reported
   separately.

## Afterwards

- **People.** Settings → People and access. Invite with the least role
  that works; TRACE sends no mail, so pass the link on yourself.
- **Claude.** Settings → Integrations → Connect a client, and run the
  one command it shows on the computer Claude is on. Read-only unless
  you choose otherwise; renewed and revoked from the same page.
- **Scripts.** Settings → API clients — one token per script, limited
  to an environment and to reading unless it needs more.
- **Upgrades.** `git pull && ./deploy/trace upgrade` — it backs up first.
- **Removal.** `./deploy/trace down` stops it and keeps the data.

## What to report back

Whether discovery found what is there; what each device was identified
as and whether that was right; anything Attention asked for that made no
sense; anything that needed a step not written here. Those are the
things that cannot be learned from a test network.
