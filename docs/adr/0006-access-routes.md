# 0006 — Access routes: the only thing that presents a credential

Status: accepted, implemented (Phase 9 / directive §6). Supersedes the
"what remains" list in ADR 0005 items 1–3 and 5.

## Context

Three defects had one cause — "which credential, to which host" was
re-derived on every use from the device row and a credential lookup:

- **D-02.** A credential shared by the environment was offered to any
  device claiming its protocol, at whatever address the device had at
  that moment. Change the address and the credential went there.
- **D-03.** The SSH host-key pin was stored inside the credential. One
  credential used for two hosts pinned the first and refused the second.
- **D-04.** An approval was bound to an address, not to the identity
  behind it, when no pin existed yet.

## Decision

`InfraAccessRoute` — one row per (device, protocol, provider) — records
where requests go, which credential is presented there, and what the
host proved itself to be on first contact. It is derived from the device
record the first time it is needed and **kept** from then on.

Rules (`routes/access-routes.service.ts`):

1. **Host identity belongs to the route.** Recorded on first contact,
   never replaced silently, forgettable only by a person (a reinstalled
   host), confirmable by a person who checked it out of band.
2. **A device's own credential wins** over a shared one, unless a person
   assigned the route's credential by hand; enrolling a credential for
   the device afterwards wins again.
3. **A shared credential follows a device only while the device is
   demonstrably the same machine.** Address or port changed:
   - identity on record → the route follows; the identity check refuses
     a different machine before anything is presented;
   - no identity on record → the shared credential is **withheld** until
     a person assigns one. (A device's own credential follows: it was
     enrolled for that device.)
4. **An agent cannot propose a command for a direct-SSH host with no
   identity on record.** A person makes first contact. Approvals are
   bound to the route id and a digest of the host identity as well.

`CredentialsService.getDecryptedForDevice` and
`recordHostKeyFingerprint` keep their signatures and are now backed by
the route, so polling, diagnostics, onboarding and Proxmox discovery
inherit the rules without being changed.

## Consequences

- Shared credentials work for many hosts (they did not, past the first).
- A person re-pointing a device at another machine is refused by the
  host key, not obeyed. If the host really changed, they say so
  ("forget host identity"); the next contact records the new one.
- Pins that earlier versions stored inside a device's own credential are
  adopted onto the route on first use; a pin inside a *shared*
  credential is dropped (it could be any host's).
- There is no UI for routes yet: the API is
  `GET/POST …/devices/:id/routes…` (human-only for changes). Enrolling a
  credential for a device in the existing UI also clears a withheld one.

## What it does not close

- **Creating** a device at an arbitrary address still gets a shared
  credential on first use. Only a signed-in person can create a device;
  limiting *which* people is D-01.
- First contact is still trust-on-first-use. Confirmation exists but
  nothing requires it yet (policy, D-04 remainder).
- Proxmox with "allow self-signed" and SNMP have no host identity to
  record (D-06); rule 3's withholding still applies to them.
- One route per (device, protocol, provider). A second route for the
  same protocol — SSH directly *and* SSH through an executor — needs the
  via-route work below.

## Next on this seam

Downstream devices behind an executor: a route whose provider is venya,
whose endpoint is the downstream host, and whose secret reference is
fixed by a person — so TRACE, not the agent, composes the secret-bearing
wrapper (ADR 0003). Then sessions (terminal, web proxy) bound to a route
the way a command is.

## Verification

- Unit: `access-routes.service.spec.ts` (22), `credentials.service.spec.ts`,
  `execution-binder.service.spec.ts`, `ssh-connector.spec.ts`.
- Integration, real API + PostgreSQL + two real OpenSSH servers
  (`execution-stack.spec.ts`, "access routes"): identity recorded and
  confirmed; two hosts on one shared credential; a re-pointed device
  refused before authentication, for a person; a shared credential
  withheld and presented to nobody, then assigned; agent refused for an
  unidentified host; cross-environment assignment refused.
  The second server accepts the same key, so "no login there" means
  TRACE declined to offer it.
- The migration's SQL was applied to PostgreSQL 19 by script, not by
  `prisma migrate deploy`.
- Live: not run.
