# Upgrading

What changes when you move between versions: migrations to apply,
settings that appear, and behaviour that is different afterwards.
Newest first.

## 0.13.0 — a topology people arrange (3 Dec 2026)

`./deploy/trace upgrade` (backs up first, builds, migrates, restarts).
From source: `npm install`, then `npx prisma migrate deploy` in
`apps/api`.

One migration, `20261203010000_topology_manual_links_and_layout`. It is
additive:

- the kind of a relationship can now be `MANUAL` (drawn by a person),
  and a relationship records who drew it. Existing relationships are
  untouched;
- a new table, `infra_topology_layouts`, keeps where people put devices
  on the map — one row per environment, created the first time someone
  moves a device.

Nothing changes for an existing map until someone arranges it. A
program reading the topology (an MCP client, an API client) now also
receives `layout.positions` and may see relationships of kind `MANUAL`;
a client that only knew `VERIFIED` and `INFERRED` should treat `MANUAL`
as "a person said so, TRACE did not observe it".

## 0.12.0 — interface, dependencies (2 Dec 2026)

`./deploy/trace upgrade`. No migration and nothing to do afterwards. A
connected MCP client keeps working without being connected again.

## 0.11.1 — connecting MCP clients after an upgrade (1 Dec 2026)

`./deploy/trace upgrade`. No migration. The proxy is re-created (a
second or two without the interface) so that it serves the certificate
of its own authority at `/trace-ca.crt`.

If a client connected on 0.11.0 fails with "not signed by an authority
this bridge trusts": Settings → Integrations → **Connect again** on that
connection, run the new command (it now carries the certificate), and
restart the client. Connections that show "Never connected" are
leftovers and can be revoked.

## 0.11.0 — connecting MCP clients (30 Nov 2026)

### Apply

- Container install: `./deploy/trace upgrade` (backs up first, builds,
  migrates, restarts). From source: `npm install`, `npx prisma migrate
  deploy` in `apps/api`, and `npm run bundle --workspace
  packages/mcp-server` once so the API has a bridge to hand out.
- One migration: `20261130170000_mcp_connections`. It adds columns to
  `infra_api_clients` (kind, client type, setup-code hash and expiry,
  lifetime, when enrolled, when last seen and with which bridge
  version). Existing API clients become kind `api` and are otherwise
  untouched. Nothing is deleted.

### What you should do afterwards

**Reconnect your MCP clients as connections.** Settings → Integrations →
Connect a client, run the command it shows. This replaces whatever was
in the client's configuration under the name `trace` (after copying the
configuration aside) with an entry that holds no token.

If Claude was answering `401: Not authenticated` on a container install:
that was a token the installation did not know — one generated into
`apps/api/.env`, as the old instructions said, which a container never
reads. A connection does not depend on that token at all.

**Then turn the shared token off**: add `TRACE_MCP_SHARED_TOKEN=off` to
`deploy/.env` (container) or `apps/api/.env` (source) and restart. Until
you do, the one token every client used to share still works, with
access to everything. New installs start with it off.

### New settings

| Setting | Default | Meaning |
| --- | --- | --- |
| `TRACE_PUBLIC_API_URL` | set by the container deployment from its hostname and port; unset from source | The address MCP clients are told to reach the API at |
| `TRACE_MCP_SHARED_TOKEN` | `on` for an existing install, `off` written by `init` for a new one | Whether the shared token is honoured |
| `TRACE_MCP_BRIDGE_DIR` | the bridge built beside the API | Where the API finds the bridge it hands out |

### Behaviour that is different

- **`401` answers for a bearer token** now carry a `code` and say which
  case it is: `AUTH_REQUIRED` (nothing presented), `TOKEN_NOT_RECOGNIZED`,
  `TOKEN_REVOKED`, `TOKEN_EXPIRED`. The message for the last three is no
  longer "Not authenticated". A script that matched on that text needs
  the code instead.
- **New public routes** (no sign-in): `GET /infra/mcp/install.sh`,
  `GET /infra/mcp/bridge.cjs`, `GET /infra/mcp/bridge.json` — open-source
  files, identical for everyone — and `POST /infra/mcp/enroll`, which
  exchanges a setup code and is rate-limited.
- **The proxy serves `/trace-ca.crt`** — the certificate of its own
  authority, never the key — when it is using its own authority.
- **`trace_get_health` for a read-only connection** answers from the
  last recorded state and says so (`checkedNow: false`) instead of being
  refused; `trace_list_alerts` likewise leaves out the audit record it
  may not read and says it did.
- The bridge is no longer started as `node …/packages/mcp-server/dist/index.js`
  with a token in the client's configuration. That still works for the
  shared token (the same environment variables are read), but it is not
  the documented way and gets none of the diagnostics.
- MCP connections do not appear under Settings → API clients; they have
  their own list under Integrations. They are the same kind of thing
  underneath and are revoked the same way.

## 0.10.0 — interface, invitations by body, plan limits (30 Nov 2026)

### Apply

```bash
npm install          # new packages for the interface and its tests
```

No migration. In a container install: `./deploy/trace upgrade`.

### Behaviour that is different

- **Invitation routes changed.** The token is no longer part of the
  address: `POST /infra/auth/invites/describe` and
  `POST /infra/auth/invites/accept`, both with `{ "token": … }` in the
  body. A link is now `…/invite#<token>`. Invitations made before this
  version still work when opened as a new-style link; an old-style link
  does not.
- **The interface was rebuilt** (ADR 0014). Navigation is Overview,
  Attention, Infrastructure, Topology, Activity; a device opens as a
  workspace with tabs. The Monitoring view is gone. People, invitations
  and API clients are under Settings.
- **The interface offers only what a role allows** — a Viewer is not
  shown the terminal, discovery or forms. This is presentation: the
  server already refused those (ADR 0013).
- **A plan's limits are enforced by the server** on the routes that
  create environments, devices and invitations, answering
  `402` with `code: "PLAN_LIMIT"`. Every self-hosted installation has no
  limits, so nothing changes in practice.
- A next step now says "set by a person" when a person, not TRACE, said
  what kind of device something is (`identification.basis: "stated"`).

### New commands

```bash
npm test --workspace apps/web                 # component tests
npm run prisma:seed:demo --workspace apps/api # a demonstration network on documentation addresses
TRACE_E2E_DATABASE_URL=postgresql://…/something_test npm run test:e2e:app --workspace apps/web
```

## Organizations, roles and API clients (30 Nov 2026)

### Apply

```bash
cd apps/api && npx prisma generate && npx prisma migrate deploy   # 20261130080000_organizations_and_access
```

The migration rewrites data, in one way: if the installation already has
an account or environments, it creates one organization ("Home"), makes
it the owner of every environment, and makes every existing account its
owner. Account addresses are stored in lower case. Nothing is removed.

### Behaviour that is different

- **Nothing changes for one person using TRACE alone.** You own the
  organization; you administer every environment.
- **Being signed in is no longer enough** (ADR 0013). What a person may
  see and do is decided per environment by their role — viewer,
  operator or admin — and refused by the server otherwise. An
  environment someone has no access to answers "not found".
- **More people:** an owner or admin invites someone
  (`POST /infra/organizations/:id/invites`) and hands them the link;
  they choose their own password. First-run setup no longer doubles as
  the only way an account can exist — it still works once only.
- **Programs get their own tokens**
  (`POST /infra/organizations/:id/clients`): named, limited to chosen
  environments and capabilities (`read`, `history`, `probe`,
  `propose`), revocable one at a time. Use one per MCP client. The token
  is shown once.
- `TRACE_MCP_SERVICE_TOKEN` **still works** and still reaches every
  environment. It is the legacy path: it names nobody and cannot be
  limited. Prefer a client token; a later release will let the shared
  token be switched off.
- Proposals record which program made them (`client:<id>`), not just
  that a program did.
- Approving a proposal takes the right to do what it proposes, not only
  the right to approve.
- Five wrong passwords lock password sign-in for that address for a
  minute, doubling to fifteen. A security key is not affected.
- New: `POST /infra/auth/password` (change your own password),
  `GET /infra/auth/me` now returns the account's address and
  organizations, `GET …/environments/:id/access/mine` says what the
  caller may do there.
- Fixed: `GET …/devices/:id/metrics` returned any device's history
  regardless of the environment in the path.

## Device identity (30 Nov 2026)

### Apply

```bash
npm install                                                       # two new dependencies: oui-data, dns-packet
cd apps/api && npx prisma generate && npx prisma migrate deploy
# 20261130060000_identity_evidence    evidence table; classification and confirmed fields on devices; six categories
# 20261130070000_provider_reference   providerRef on devices; moves Proxmox guest references out of notes
```

The second migration rewrites data, narrowly: where a device's notes
hold the JSON reference Proxmox discovery wrote there (an object with a
`vmid`), it moves to the new `providerRef` column and the notes are
cleared. Notes a person wrote — text, or their own JSON — are not
touched.

### Behaviour that is different

- **A discovered device is no longer named after its network card.** A
  scan looks at each host it finds and reports what it concluded, how
  sure it is and why; where nothing identifies a device it says
  **Unknown** (ADR 0012). Existing devices keep their category until
  they are looked at again.
- **What you set stays set.** Editing a device's name, category,
  manufacturer, model or operating system marks that field as confirmed;
  discovery and re-identification no longer overwrite it.
- New categories: Server, Hypervisor, Wireless access point, Phone or
  tablet, Smart device, Unknown device.
- A scan is slower (each host is looked at) and, where TRACE cannot see
  hardware addresses itself, asks up to three devices it already signs
  in to for their neighbour tables.
- After a successful sign-in TRACE asks the device what it is and what
  it has seen of its neighbours.
- Proxmox discovery records each guest's hardware address and addresses,
  recognizes guests that are already in the inventory instead of adding
  them twice, and no longer writes to a device's notes. Its result adds
  `recognized` and `possibleDuplicates`.
- An agent-proposed edit to a device's notes is now administrative, not
  destructive: notes no longer decide which guest an action lands on.
- New diagnostics: `identity_facts`, `storage_overview`,
  `neighbor_table` (all read-only). New API:
  `…/devices/:id/identity` and `…/identity/refresh`.

## Accepted host identity (30 Nov 2026)

### Apply

```bash
cd apps/api && npx prisma generate && npx prisma migrate deploy   # 20261130040000_accepted_host_identity
```

Additive (one column). No data is rewritten.

### Behaviour that is different

- **An SSH host must be accepted by a person before TRACE presents
  anything to it** (ADR 0011). Open the device: "What TRACE needs" shows
  who answers at its address; accept it, and the route works. There is
  no longer any trust on first contact.
- SSH routes that already have a recorded identity keep working and are
  labelled "recorded on first contact". Routes that hold a credential
  but were never contacted now wait for acceptance — commands and health
  checks to them fail with a message saying so.
- Resetting a route's identity no longer trusts the next thing that
  answers.
- New API: `…/routes/:id/accept-identity`. Removed from results:
  `newlyPinnedHostKeyFingerprint`.

## Deployment, route trust, discovery scopes, SAP (29 Nov 2026)

### Apply

```bash
cd apps/api && npx prisma generate && npx prisma migrate deploy
# 20261129190000_route_trust            contact outcome, identity-mismatch evidence, trust expiry on access routes
# 20261129230000_device_probe_evidence  what a port check saw, on the device
```

Both are additive; no data is rewritten. A containerised install applies
them by itself (`./deploy/trace upgrade`, or `up`).

### New settings

| Setting | Effect |
|---|---|
| `TRACE_MASTER_KEY_FILE` | Read the master key from a file (must not be readable or writable by other users) instead of `TRACE_MASTER_KEY`. Used by the containerised deployment. |
| `TRACE_DISCOVERY_SCOPES` | Comma-separated CIDR ranges TRACE may look at. **Set, even to empty: exactly those ranges** (empty = discovery off). **Not set at all: the network TRACE's own machine is on**, as before. A containerised install always sets it. |
| `TRACE_VERSION` | Reported by `GET /health/ready`. |

### Behaviour that is different

- **A scan can no longer be pointed anywhere.** `POST …/discovery/scan`,
  `…/ping` and `…/nmap` refuse a target outside the authorized scopes
  (403), and one scan covers at most 1,024 addresses. Before, the scan
  route swept whatever range the request named — and an AI agent may
  call it. If you scanned a network other than the one TRACE's machine
  is on, list it in `TRACE_DISCOVERY_SCOPES`.
- Discovery works on Linux and in containers: no `arp`, `route`, `ping`
  or `nmap` needed. Where nmap is absent, hosts are found by a TCP
  check, and the result says so.
- `GET /health/ready` (new) answers 503 when the database is
  unreachable; `GET /health` is unchanged.
- Pending approvals moved from Settings to the new **Attention** view.
- New API: `…/devices/:id/next-step` (+ `/probe`, `/protocol`,
  `/identity`, `/answer`, `/verify`), `…/pending`, `/infra/plan`,
  `…/routes/:id/trust`, `…/routes/:id/revoke`.

### Check it

```bash
./deploy/test/deployment-test.sh        # needs Docker; builds a throwaway install and removes it
```

## Access routes (directive §6)

### Apply

```bash
cd apps/api && npx prisma generate && npx prisma migrate deploy   # 20261129150000_access_routes
```

Additive: one enum (`InfraAccessProvider`) and one table
(`infra_access_routes`). No data is rewritten. Routes are derived per
device the first time each is used.

### Behaviour that is different

- **A shared (environment-wide) credential now works for many hosts.**
  Each host's SSH identity is recorded on its own route.
- **Changing a device's address or port no longer redirects a
  credential blindly.** If the host's identity is on record, the new
  address must present the same host key or the connection is refused
  before authenticating. If it is not on record and the credential is a
  shared one, the credential is withheld from that device until a person
  assigns one (`POST …/devices/:id/routes/:routeId/credential`) or
  enrolls a credential for the device.
- **A legitimately reinstalled host** now needs a person to say so:
  `POST …/devices/:id/routes/:routeId/forget-host-identity`. Previously
  the pin lived in the credential and re-enrolling the credential
  dropped it.
- **An agent cannot propose a command for an SSH host TRACE has never
  connected to.** Run a health check or a command on it once, as a
  person.
- Pending approvals from before this change are refused when approved
  (their binding has no route); propose again.
- SSH host-key pins stored inside a *shared* credential by earlier
  versions are ignored; each host is identified afresh on first contact.
  Pins inside a device's own credential are carried over.

## Phase 4A — execution integrity

### Apply

```bash
cd apps/api
npx prisma generate
npx prisma migrate deploy     # applies 20261129020000_execution_integrity
```

The migration:

- adds `binding` and `expiresAt` to `ai_pending_actions`;
- adds `destination` and `secretBearing` to `infra_command_runs`, and an
  index on `(status, startedAt)`;
- adds the `INTERRUPTED` command status;
- **marks every approval that is still pending as `EXPIRED`.** Approvals
  proposed before this version carry no record of what they were
  proposed against, so they can no longer be approved. Ask for them to
  be proposed again.

It is additive apart from that one `UPDATE`. There is no down
migration; to roll back the code, the new columns can simply be left in
place (the previous code ignores them), but `INTERRUPTED` rows would
need their status rewritten first because the previous code's enum does
not include it.

If the `VENYA_AGENT` migration (`20261128190000`) has not been applied
yet, `migrate deploy` applies both, in order.

### New settings (all optional)

| Variable | Default | Meaning |
|---|---|---|
| `TRACE_APPROVAL_TTL_MS` | `900000` (15 min) | How long an agent proposal can wait for approval. Clamped to 1 min–24 h. |
| `TRACE_MAX_CONCURRENT_COMMANDS` | `16` | Commands in flight across the API process. |
| `TRACE_MAX_CONCURRENT_COMMANDS_PER_DEVICE` | `2` | Commands in flight against one device. |

### Behaviour that is different

- **Approvals expire** and are bound to the device as it was reached
  when the action was proposed. If the device's address, port, route or
  credential changes before approval, the approval is refused and the
  action has to be proposed again.
- **An agent's proposal can be refused up front** — unknown device, no
  credential, an inline secret, or a command naming venya secrets —
  instead of failing after someone approves it.
- **The MCP service token can no longer call** state-changing routes
  other than the ten it uses (see `docs/adr/0004-…`). If you scripted
  anything against the API with that token, use a signed-in session.
- **An agent cannot propose a `--secret` command** on a venya executor.
  A person can still run one from the console; its output is shown once
  and not stored.
- **A third simultaneous command on one device is refused** (HTTP 429)
  rather than run.
- **Timed-out and cancelled SSH commands are ended on the device**, and
  the output printed so far is returned.
- **Runs lost to a restart** show as `INTERRUPTED`.
- `POST …/ai/pending-actions/:id/approve` returns **410** for an expired
  proposal. Cancelling a run that is not in this environment returns
  404 (it used to return `{ "cancelled": false }`).
- Pending-action records now include `binding`, `expiresAt` and
  `expired`; command runs include `destination`, `secretBearing` and
  `outputStored`.

### Check it

```bash
cd apps/api && npm run typecheck && npm run lint && npm test
PG_ADMIN_URL=postgresql://<user>@127.0.0.1:5432/postgres ./test/execution-stack/run.sh
```

The second command needs a PostgreSQL you can create a database on and
an `sshd` binary (macOS ships one at `/usr/sbin/sshd`). It creates only
`trace_exec_stack_test`.
