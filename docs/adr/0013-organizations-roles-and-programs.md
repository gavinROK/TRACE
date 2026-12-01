# 0013 — Who may see and do what: organizations, roles in an environment, and programs with their own tokens

Status: **accepted** — built. Closes the largest open risk (debt item
D-01) for people, and most of D-07 and D-08 for programs.

## Context

TRACE had one account. The access guard asked one question — is this
caller signed in? — and a signed-in caller could do everything in every
environment. That was tolerable only because a second account could not
be created. The moment it could, the first person added would have been
handed every credential's use, every host's trust decision, and every
other environment.

Programs were worse off. One shared token from TRACE's configuration
spoke for every MCP client there would ever be, in every environment,
with no name, no expiry and no way to take access back from one of them
without taking it from all.

And the interface was beginning to leave things out for people who
"should not" see them. Leaving something out of a page is not a
decision about who may do it.

## Decision

**Every request is answered by the server in two steps — who is this,
and may they do this here — and the second step starts from the
organization that owns the environment.**

### The shape

- An **organization** owns environments. Everything in an environment —
  devices, credentials, routes, history — is reached only through it.
- A **person** belongs to organizations. In each they are an **owner**,
  an **admin** or a **member**. Owners and admins administer every
  environment the organization has. A member has what each environment
  grants them, and nothing where nothing was granted.
- In an environment a person is a **viewer**, an **operator** or an
  **admin**. Each is everything the one before it is, and more:

  | | Viewer | Operator | Admin |
  |---|---|---|---|
  | See devices, topology, status, metrics, routes | ✓ | ✓ | ✓ |
  | Read the record (audit log, command history, what awaits approval) | | ✓ | ✓ |
  | Scan, identify | | ✓ | ✓ |
  | Add, edit, remove devices | | ✓ | ✓ |
  | Cause a stored credential to be presented (health check, diagnostic) | | ✓ | ✓ |
  | Run commands and actions | | ✓ | ✓ |
  | Approve or reject what a program proposed | | ✓ | ✓ |
  | Accept, confirm or reset a host's identity; manage routes | | | ✓ |
  | Enroll, assign, delete credentials | | | ✓ |
  | Connect integrations | | | ✓ |
  | Say who else has access | | | ✓ |

  The line between operator and admin is the line between *using* what
  is trusted and *deciding* what is trusted.
- A **program** — an MCP server, the command line, a script — gets its
  own token: named, limited to listed environments, limited to listed
  capabilities (`read`, `history`, `probe`, `propose`), optionally
  expiring, revocable on its own. The token is shown once and stored
  only as a hash. A program is never a person: it has no role and no
  standing in an organization, and the only state-changing routes open
  to it remain the ones marked `@AgentRoute` (ADR 0004).

The whole policy is one file of code (`authz/permissions.ts`): eleven
permissions, three roles, four capabilities. It is deterministic, and
nothing else grants anything.

### Enforcement

`TraceAccessGuard` sits in front of every `/infra` route and asks
`AuthorizationService`. Where the path names an environment, the caller
needs access to it and the permission the route declares (`@Requires`).

**Closed by default, twice:**

- A route that declares nothing asks for `environment.read` to read and
  `environment.manage` — an admin — to change anything. A route nobody
  annotated is one only admins can use.
- A state-changing route outside any environment or organization must
  say who it is for, or it is refused for everyone.

**Two refusals, deliberately different.** No access at all is answered
"not found" — the same answer as for an environment that does not
exist, so someone outside an organization cannot learn what it has.
Access without the needed permission is answered "forbidden", naming
the role it takes.

**Not only at the door.** Authorization is asked wherever someone acts
without a request in hand: a tool the assistant runs is checked against
the person it runs for, and approving a proposal takes both the right
to decide and the right to do the proposed thing. *An approval is a
person lending their own authority; nobody can lend what they do not
have.* An operator cannot approve opening a credential window, and the
request stays pending for someone who can.

**Membership first.** A grant left behind by someone removed from the
organization gives nothing. Access is looked up on every request, so
removing a person ends it on their next one — their session is not what
gave it.

### The rules that keep an organization its own

There is always at least one owner. Only an owner makes, changes or
removes an owner. Nobody changes their own standing. An invited person
sets their own password through a link that works once, for seven days,
and is stored only as a hash; nobody sets a password for someone else.

### A single-person install stays simple

First-run setup creates the account and the organization it owns. An
installation that already existed gets one organization that owns every
environment, with the existing account as its owner (the migration does
this). Nothing new has to be understood or configured to keep using
TRACE alone.

### Signing in

Five wrong passwords for an address lock password sign-in for that
address — one minute, doubling to fifteen. It is counted per address
typed, whether or not an account exists (so it reveals nothing) and
without relying on the caller's network address, which TRACE behind its
own front end does not see. A security key is not subject to the lock.
A person changes their own password by giving the current one; their
other sessions end.

### Subscriptions cannot grant access

Plans are absent from the policy on purpose. An entitlement says whether
a feature exists for an organization; it is checked separately and can
only take something away. The answer to "may they?" is
`entitled AND permitted`, and nothing a plan says can make the second
half true.

## Consequences

- Every request costs two or three small indexed queries more.
- "Not found" for an environment someone has no access to means a
  mistyped address and a forbidden one look alike. That is the price of
  not revealing what exists.
- Operators cannot onboard a device end to end: accepting a host's
  identity and enrolling its credential take an admin. Deliberate; it
  may prove too strict for small teams, and is one line to change.
- The shared token still works and still reaches every environment —
  removing it would break every existing MCP setup. It is now the
  legacy path; per-client tokens are the way to connect a program.
- Access is per environment. **Per-device permissions are not built**:
  whoever may run commands in an environment may run them on every
  device in it. The check already takes the device as an argument, so
  narrowing it later does not change its callers.
- Installation-wide settings (the assistant's provider key, discovery
  scopes, the plan) belong to no organization. One installation is one
  organization in practice — nothing creates a second — and a hosted,
  multi-organization TRACE must move those settings under the
  organization first (debt D-33).

## Alternatives rejected

- **Hide what a person may not use in the interface.** That is
  presentation. The server refuses either way; the interface asks the
  server what the person may do so it can leave out what would only be
  refused.
- **A policy engine or a policy language** (OPA, Casbin, Cedar). Three
  roles and eleven permissions are one readable file. A general engine
  would be a second place to be wrong, and a dependency in the most
  sensitive code path. Worth revisiting if custom roles are ever sold.
- **Roles on the organization only.** Then a contractor given access to
  a lab could reach production.
- **Custom roles now.** Nobody has asked, and every custom role is a
  combination nobody reviewed.
- **Let an approval authorize by itself.** Then the least privileged
  person with the right to decide could launder anything a program
  proposed.
- **Per-network-address rate limiting for sign-in.** Behind the
  deployment's own front end every caller has the same address.

## How it is verified

- **Unit:** the role tables; `AuthorizationService` over organizations,
  people, grants and programs; the guard; the sign-in limiter. Two
  tables are asserted exactly, so they cannot drift unreviewed: every
  route with what it asks for (`permission-surface.spec.ts`, 106
  routes) and every state-changing route open to a program
  (`agent-surface.spec.ts`).
- **Integration (real API, real PostgreSQL), `access-stack.spec.ts`:**
  two organizations and one of every kind of person. *Every* route
  under an environment is called — unsigned (401), by an outsider and
  by a member with no access (404, identical to a missing environment),
  and by a viewer, operator and admin (refused exactly what the role
  lacks, let through to everything it has). Then ids from another
  organization are sent through an environment the caller does
  administer: devices, routes, credentials, approvals, conversations —
  none is reachable, and the database is checked afterwards. Then
  invitations, ownership rules, removal, programs and their tokens, and
  approvals across roles.
- **Found by it:** the metrics route returned a device's history for
  any device id, whatever environment the path named. Fixed, and the
  sweep now holds it.
- **Migration:** run against PostgreSQL with an existing account and
  environments — one organization created, environments attached, the
  account its owner — and against an empty database (nothing created).
- **Not verified:** in a browser (there is no interface for members or
  API clients yet), or with a real second person.
