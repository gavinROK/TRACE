# 0005 — One resolver decides how a device is reached

Status: accepted; first step implemented (Phase 4A), the rest is
Phase 4C.

## Context

"Which protocol, which address, which credential?" was answered
separately in the console engine, the actions service and (still) the
polling and diagnostics services, each with its own loop over the
device's protocols. ADR 0001 needs that answer computed once and
compared; the access-route model recorded in `ARCHITECTURE.md` needs a
single place to change.

## Decision

`AccessResolverService.resolve(environment, device, operation)` returns
one object: device identity, protocol, provider, destination, port,
credential reference and scope, plus the live connector and decrypted
credential for exactly one call (hidden from serialization). The
command engine, the actions service and the approval binder use it.

Today it derives the answer from the device row (protocol order, first
address, credential lookup with the long-standing SSH fallback). When
`InfraAccessRoute` rows exist it will read them instead; its callers and
the binding format do not change.

## What remains (Phase 4C)

1. `InfraAccessRoute` (device, protocol, provider, destination, port,
   credential reference, host-key pin, priority, created by a person)
   with a backfill from current device rows.
2. Polling and diagnostics resolve through the resolver too.
3. Host-key pins move from the credential row to the route
   (the project's working notes D-03).
4. Downstream devices behind an executor become inventory with a route
   whose provider is venya and whose secret reference is fixed by a
   person (ADR 0003, "Consequences").
5. Environment-wide credentials stop being offered implicitly: a route
   names its credential.
