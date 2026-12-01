# 0001 — An approval is bound to exactly what it would do, and expires

Status: accepted, implemented (Phase 4A).

## Context

An AI surface (the assistant, or an MCP client) can only propose a
device-affecting action; a person approves it. Before this change an
approval covered a *tool name and its arguments* — a device **name** and
a command. Three gaps followed:

1. **The name could come to mean something else.** Between proposal and
   approval a device's address, port, protocols or credential could be
   changed (by anyone, including by another approved agent proposal).
   The approved command would then run against a different machine, or
   present a different credential, than the approver had in mind.
2. **What ran was not what was proposed.** The queue stored the
   arguments *after* the secret scrubber had run over them, and executed
   the stored copy. A command containing secret-shaped text ran with
   `[REDACTED]` in it.
3. **An approval never lapsed.** A proposal from last week could be
   approved today.

## Decision

- When a device-affecting action is proposed (`execute_command`,
  `execute_group_command`, `perform_action`), TRACE resolves — right
  then — how each target would be reached, and stores it with the
  proposal as its **binding**: device id, protocol, provider (direct or
  venya), destination address, port, credential row id, credential scope
  (the device's own, or shared by the environment), and for hypervisor
  actions a digest of the device details that select the guest. The
  binding also carries a digest of the exact command/action and the
  clamped timeout. It contains no secret.
- A proposal that cannot be bound (unknown device, no usable credential)
  is refused when it is proposed. Nobody is asked to approve something
  that could not run.
- A proposal the scrubber would alter is refused. The stored input is
  therefore exactly the proposed input, and the queue still never holds
  a secret.
- Every proposal expires (`TRACE_APPROVAL_TTL_MS`, default 15 minutes,
  1 minute–24 hours). Expiry is part of the atomic claim that approves
  it — `UPDATE … WHERE status = PENDING AND expiresAt > now` — not a
  check made beforehand.
- At execution the engine resolves the target again, **once**, compares
  it field by field with the binding, and refuses if anything moved. If
  nothing moved it sends the command using *that same resolution* —
  there is no second lookup between the comparison and the call.
- The tool registry will not run a device-affecting tool without an
  approval context, and checks the command/action digest and the target
  list against the binding before calling the engine.
- `ApprovalsService` refuses to store a device-affecting action that has
  no binding. Bypassing `ProposalsService` yields an error, not an
  unbound approval.

## Consequences

- An approval refused because its target moved is **spent**: the action
  must be proposed again, which re-binds it to the current target and
  shows that to the approver.
- Reconnecting venya (a new session row) invalidates pending approvals
  for executor devices. That is intended: the identity acting changed.
- Commands that merely *look* like they contain a secret (the scrubber's
  patterns are broad) can no longer be proposed by an agent; a person
  can still run them in the console. Previously they ran mangled.
- Approvals proposed before this version carry no binding or expiry and
  are marked `EXPIRED` by the migration.

## What it does not cover

- **The destination's identity beyond its address.** For direct SSH the
  host-key pin is the control; today it lives on the credential row and
  is trust-on-first-use (see the project's working notes D-03, D-04).
- **A person's own commands.** The console resolves and runs in one
  step; there is no gap to protect.
- **`update_device` and other non-executing proposals** are not bound
  (they do get expiry and exact-input storage). An agent-proposed edit
  to where a device is reached is classified destructive instead.

## Alternatives rejected

- *Snapshot the credential and destination into the approval and run
  from the snapshot.* Would put key material, or a long-lived reference
  to a stale address, in the queue, and would run against a target the
  inventory no longer describes.
- *Lock the device row while an approval is pending.* Lets an agent
  freeze inventory by proposing things.
- *Sign the row with an HMAC.* Execution happens inside the approving
  request, never by polling the row, so a database writer gains nothing
  the approver would not see.

## Verification

- Unit: `access/*.spec.ts`, `approvals.service.spec.ts`,
  `command-execution.service.spec.ts`, `actions.service.spec.ts`,
  `ai-tools.registry.spec.ts`, `proposals.service.spec.ts`.
- Integration (real API, real PostgreSQL, real OpenSSH target):
  `execution-stack.spec.ts` — retargeted port, changed address, swapped
  credential, reused name, expiry, double approval, restart with an
  approval pending. Removing the comparison makes four of those fail
  (checked by mutation).
- Integration (real venya server, no executor): `venya-stack.spec.ts` —
  binding names venya as the route; a replaced venya session invalidates
  the approval.
- Live (homelab): not yet run. See the project's working notes.
