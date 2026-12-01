# 0011 — A credential is presented only to a host identity a person accepted

Status: **accepted** — built. Replaces the trust-on-first-contact part
of ADR 0006; the rest of 0006 (routes, per-route identity, credential
rules) stands.

## Context

Until now a direct SSH route recorded its host's identity the first
time TRACE connected: whatever answered at the address was trusted, and
the credential was presented to it in the same connection. Three things
followed from that.

1. **Resetting an identity trusted whatever answered next.** A person
   resets a route because the host changed — which is exactly when
   "whatever answers" deserves a look.
2. **A shared credential went to a brand-new device on first use**
   (debt item D-02), unseen by anyone.
3. The System Autonomous Prompting flow (ADR 0007) already did better —
   it shows who answers before a credential is sent — but only on that
   one path. Two rules for the same act.

An SSH client at a terminal does not do this. It shows the key and asks.
TRACE was answering that question on the operator's behalf.

## Decision

Where the far end can show an identity before anything is presented to
it — today, direct SSH — **a route has no identity until a person has
looked at what answers and accepted it, and nothing is presented on a
route without one.**

- `…/next-step/identity` reads the host key and presents nothing (the
  handshake is refused the moment the key is seen).
- `…/routes/:id/accept-identity` records the identity the person was
  shown, with who accepted it. It records only where none stands: a
  second identity cannot be installed over the first.
- Resetting an identity leaves the route without one. It trusts nothing
  new.
- The rule is enforced in three places, each sufficient on its own: the
  route withholds the credential (`CredentialsService`), the SSH
  connector refuses to connect with a credential and no identity on
  record, and it compares the presented key with the recorded one
  before authentication begins.
- Nothing records an identity automatically any more. The connector's
  in-process memory of "the first key seen" is gone with it.

Three levels are shown for an identity: **accepted** (a person was shown
it), **verified** (a person compared it with the host itself), and
**recorded on first contact** for identities that predate this rule —
they keep working and are labelled as what they are.

Agents cannot look, accept or reset: all three are people-only routes.

## Consequences

- Adding an SSH device costs a person one look and one click more than
  before. That is the point; the interface puts both on the device, in
  the step that asks for them.
- An agent-driven onboarding now stops at "a person must accept this
  host's identity" instead of completing by itself.
- D-02 (shared credential to a new device) and D-25 (reset trusts the
  next answer) are closed by the same rule.
- HTTPS routes (the Proxmox API) still do not pin a certificate (D-06).
  This rule adds a requirement where one can be met; it does not claim
  those routes are identified.
- Upgrading: SSH routes that hold a credential but were never contacted
  will wait for acceptance. Routes with a recorded identity are
  unaffected.

## Verification

Unit: route states, acceptance (once, never over another identity, only
a well-formed key), credential withholding by protocol and provider, the
connector refusing without an identity. Real protocol (PostgreSQL + a
real OpenSSH server, sandbox and Mac): a person's command, an agent's
proposal and a health check all present nothing to an unaccepted host —
measured as zero logins on a server that *would* accept the key; after a
reset, the machine that answers gets nothing until accepted; a different
identity cannot be accepted over an existing one; with no identity on
record the server sees no connection at all. Containerised deployment
test: the same refusal through the deployed stack.
