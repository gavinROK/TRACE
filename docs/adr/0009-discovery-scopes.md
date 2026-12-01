# 0009 — Discovery only inside explicitly authorized networks

Status: **accepted** — built in `apps/api/src/infra/discovery/`.

## Context

Three things were wrong with how TRACE decided where it may look.

1. **The scan route took any range.** `POST …/discovery/scan` accepted a
   CIDR from the request body and swept it. The interface showed a
   proposed range and said nothing outside it would be scanned, but the
   server enforced nothing — and the route is one an AI agent may call.
   Anyone signed in, or an agent, could have TRACE's host sweep a
   network it has no business in. `…/discovery/ping` and
   `…/discovery/nmap` took arbitrary targets too.
2. **"The network this machine is on" is the wrong network in a
   container.** There it is the container platform's bridge: the
   database and the other services, not the operator's LAN — which
   TRACE then refused to onboard.
3. **Discovery assumed macOS tools.** `arp -a`, `route -n get default`
   and BSD `ping` flags. On Linux, and in a slim container image, a scan
   failed outright; and `ping -t 2` means "two-second timeout" on macOS
   but "two hops" on Linux.

## Decision

**Scopes are authorized by the operator, not by a request.**
`TRACE_DISCOVERY_SCOPES` is a comma-separated list of CIDR ranges.

- Set (even to empty): exactly those ranges; empty means discovery is
  off. A deployment always sets it, so a container never treats its
  bridge as "its network".
- Not set at all: the network TRACE's own machine is on, as before — the
  development case, a laptop on the LAN it manages.
- A malformed entry authorizes nothing and is logged; it is never read
  as something wider.

**Every path that sends traffic to an address someone supplied checks
the scope:** scan, ping, nmap sweep, onboarding, and the SAP port check.
A caller chooses *which part* of an authorized network to look at, never
whether a network is authorized. One scan covers at most 1,024 addresses
(a /22).

**Discovery needs no host tools and no privilege.** The neighbour table
is read from `arp -a` where it exists and from `/proc/net/arp`
otherwise; the gateway from `route` or `/proc/net/route`. Where nmap is
not installed, liveness is judged the way an unprivileged `nmap -sn`
does it: a host that accepts *or refuses* a TCP connection on one of a
few common ports is there. Nothing is sent or read on those connections.
Neighbours outside the range being scanned are left out of its result.

## Consequences

- An agent, or a person, can no longer point TRACE at a network the
  operator did not authorize — this is enforced in the service, not the
  interface.
- A fresh deployment discovers nothing until its operator names a
  network. `./deploy/trace init` suggests the host's LAN and `up` says
  when discovery is off.
- Through NAT there are no MAC addresses, so no vendor guess; and a host
  that drops every packet is invisible to a TCP check. Both are stated
  in the interface next to the result.
- Scopes are per installation. Per-environment scopes, with their own
  authorization, belong with resource-level authorization (D-01).
- Devices a person adds by hand are not restricted to these ranges:
  the scopes govern what TRACE goes looking for, not what a person
  explicitly asks it to manage.
