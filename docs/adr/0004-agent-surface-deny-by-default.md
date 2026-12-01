# 0004 — The MCP service token is denied what was not explicitly opened

Status: accepted, implemented (Phase 4A).

## Context

`TraceAccessGuard` accepted the MCP service token on every guarded
route. Whether an agent could *do* something was decided controller by
controller, by remembering to add an `isMcpActor` check. Reviewing the
controllers found state-changing routes with no such check — creating
and deleting credentials, creating and deleting devices, creating
environments, importing discovered hosts, setting the AI provider key.
The MCP server never called them, but the token would have been
accepted on each.

That matters beyond tidiness: a holder of the token could create a
device at an address of their choosing and have TRACE present an
environment-wide credential to it on the next health check.

## Decision

The guard refuses the service token on any non-GET route unless the
handler is marked `@AgentRoute("proposes" | "probes")`:

- **proposes** — the handler turns the request into a pending approval.
- **probes** — the handler only looks (health check, fixed read-only
  diagnostic, subnet scan, onboarding verification).

Ten routes carry the mark. `agent-surface.spec.ts` walks every
controller in the module graph and fails if that set changes without
the reviewed list in the test changing with it, and asserts that a set
of operations stays human-only.

## Consequences

- A new state-changing route is closed to agents until someone opens it
  on purpose, in a diff a reviewer sees.
- The per-controller `isMcpActor` checks remain; on marked routes they
  are what turns a request into a proposal.
- Reads are unchanged: the token can still GET anything a guarded GET
  returns. Narrowing that is the project's working notes D-07.

## Verification

- Unit: `trace-access.guard.spec.ts`, `agent-surface.spec.ts`.
- Integration: `execution-stack.spec.ts` sends seven human-only
  operations with the token to the running API; each is refused and
  changes nothing.
