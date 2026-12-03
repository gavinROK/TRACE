# Changelog

Notable changes, newest first. TRACE is pre-1.0: a minor version may
need upgrade steps, which are in `docs/UPGRADING.md`.

## 0.13.0

### Added

- **The topology is a tree you can arrange.** Devices that hang off one
  another are drawn as branches, left to right: the gateway, what is
  plugged into it, what is plugged into that, a hypervisor's guests
  beside it. A branch folds away with one click.
- **You can say how your network is wired.** Drag the dot on a device's
  right edge onto another device — or use **Connect devices**, which
  needs no dragging — to say the second is plugged into the first.
  TRACE records it as *drawn by a person*, shows it differently from
  what it read from a device or concluded itself, and says which when a
  line is clicked. It never draws a connection on its own, and no
  program can: an AI client reads the map, with where each line came
  from, and cannot add to it.
- **Devices stay where you put them.** Drag a device anywhere; its place
  is kept on the server for everyone who can see the environment.
  **Tidy up** puts everything back where TRACE would place it.
- Operators and admins arrange the map. Viewers see it and can fold
  branches; they cannot move or connect anything, and the server refuses
  them if they try.

### Changed

- Devices with no connection to anything are still grouped by network
  and by kind, now under a heading that says so.
- The demonstration network draws its own wiring by hand, so `./deploy/trace
  demo` shows a tree.
- The map carries the credit of the library that draws it (React Flow).

### Upgrading

`./deploy/trace upgrade`. One migration, additive — see
`docs/UPGRADING.md`.

## 0.12.0

### Changed

- **The topology map reads as a map.** Devices used to sit in one long
  row. They are now drawn inside a box per network — the devices whose
  addresses start the same way — and, within it, by what they are:
  network equipment first, then servers and storage with their guests
  underneath the machine that hosts them, then everything else, then
  what has not been identified yet. Each device is a card with its kind,
  name, address and state; a device TRACE has only found, and does not
  manage, has a dashed outline. A key on the map says what the marks
  mean, including that a box is not a connection: lines are still drawn
  only for links TRACE has a record of. Search finds a device by address
  as well as by name.
- **The overview shows the state of an environment at a glance**: one
  bar for how many devices are online, offline and not yet checked; how
  much of the environment is under management; and how many devices
  there are of each kind, in proportion.

### Security

- **Dependencies with published advisories were updated.** Next.js
  16.4.2 → 16.5.0 (seven advisories: responses or cached data reaching
  the wrong client, and a bypass in image handling), body-parser 2.3.0 →
  2.4.0 (a request that could keep the API busy), cross-spawn 7.0.6 →
  7.1.2 (a way to run unintended commands on Windows) and, in the MCP
  bridge, zod 3 → 4.6.7 (memory use while checking input). What
  `npm audit` still reports is in Prisma's command-line tool — used once
  at start-up to apply database changes, reading only the installation's
  own configuration — and in the test runner and the linter, which an
  installation never runs. Each needs a major upgrade and is planned as
  its own change.

### Upgrading

Nothing to do beyond the usual `./deploy/trace upgrade`. A connected MCP
client keeps working without being connected again.

## 0.11.2

### Added

- **Deleting connections that are no longer in use.** Settings →
  Integrations: a connection that was revoked, has expired, or was never
  connected now has **Delete**, which removes it from the list. One that
  still works offers only **Revoke** — deleting never takes access away
  by accident — and the server refuses to delete it (409) until it is
  revoked. What a deleted connection did, and who deleted it, stays in
  the record.

## 0.11.1

### Fixed

- **An install upgraded to 0.11.0 handed out a connect command without
  its certificate.** The proxy kept running its previous configuration
  after the upgrade, so it did not serve `/trace-ca.crt`; the interface
  could not read the certificate and quietly offered the command meant
  for publicly trusted certificates. The proxy is now re-created whenever
  its configuration changes, and the interface shows no command — and
  says why — when an installation that signs its own certificate cannot
  supply it.
- **A connection could be made in a terminal and then fail in Claude
  Desktop** with "not signed by an authority this bridge trusts". The
  bridge leaned on whatever the terminal's Node had been told to trust
  (`NODE_EXTRA_CA_CERTS`), which the application starting it later does
  not have. A connection now carries its own trust: those authorities
  are kept with it when it is made, and the bridge uses nothing from its
  surroundings afterwards — so `check` in a terminal and the client see
  the same thing.

If you connected a client on 0.11.0 and it reports that TLS error: after
upgrading, use **Connect again** on the connection and run the new
command.

## 0.11.0 — not yet released

Not tagged, not published. Upgrade steps: `docs/UPGRADING.md`.

### Fixed

- **Connecting Claude on a container install did not work as
  documented.** The instructions named an address that is not published
  (`localhost:4000`), did not mention the installation's certificate
  authority, and had the user generate a token into a file a container
  never reads — so a client set up as instructed was answered `401 Not
  authenticated`. All three are gone from the product: see below.
- A token TRACE does not recognize, one that was revoked and one that
  expired are now told which they are, instead of "Not authenticated".

### Added

- **Connections for MCP clients** (ADR 0016). Settings → Integrations →
  Connect a client: choose the client, the environments and the access
  (read-only by default), run the one command shown. Each connection
  has its own scoped access that expires (90 days), can be renewed
  ("Connect again") and revoked on its own.
- **Setup codes.** Making a connection gives a single-use, 15-minute
  code, not a token. The token goes from the server to the bridge and
  into a file only its owner can read; it is never displayed, pasted or
  written to a client's configuration.
- **The installation serves its own bridge and installer**: one
  self-contained file built with the API, so client and server always
  match. No checkout, build or `npm` on the client's computer.
- **The installer** finds Node.js, verifies every connection (against
  the installation's own certificate authority where it has one — the
  certificate travels in the command), copies the client's
  configuration aside and adds one entry to it. Claude Desktop and
  Claude Code are set up automatically; any other MCP client gets the
  entry to add.
- **Diagnostics.** `trace-mcp check`, and every tool error, name the
  kind of failure — DNS, network, TLS, routing, authentication,
  authorization, compatibility — and what to do. Settings shows each
  connection's state, when it was last seen and its bridge version.
- **Version check** between bridge and API, with a plain message when
  they do not go together.
- `TRACE_PUBLIC_API_URL`, `TRACE_MCP_SHARED_TOKEN`, and `/trace-ca.crt`
  on the proxy (the authority's certificate, never its key).

### Changed

- The shared MCP token is legacy: still honoured where configured,
  switched off by `TRACE_MCP_SHARED_TOKEN=off`, and off on new installs.
- A read-only connection's `trace_get_health` and `trace_list_alerts`
  answer from what TRACE has recorded and say so, instead of failing.

### Security

- Certificate verification cannot be turned off anywhere in the
  connection path, and a token is sent only over HTTPS (or to the same
  computer, in development).
- A connection cannot approve what it proposed, make or change
  connections, or read a credential — checked through a real MCP client
  against the container deployment.

## 0.10.0 — not yet released

Prepared as a release candidate; not tagged, not published.

### Security

- **No trust on first contact.** A credential is presented only to a
  host whose identity a person looked at and accepted. Resetting an
  identity trusts nothing: the next thing that answers must be accepted
  again (ADR 0011).
- **Organizations, roles and per-program tokens.** Being signed in no
  longer means being an operator of everything. Organizations own
  environments; each person has a role in each environment (Viewer,
  Operator, Admin); programs get their own tokens, limited to chosen
  environments and capabilities, stored only as a hash, and revocable.
  Enforced by the server on every route, closed by default, and tested
  route by route against a real database (ADR 0013).
- A device's metrics could be read through another environment's
  address. Fixed, and covered by the route sweep.
- Sign-in is limited per address, answers the same for unknown
  addresses, and invitations carry their token in the request body and
  after the `#` of the link — never in an address a server would log.
- A plan can only refuse more of something; it is consulted after
  authorization and is never an input to a permission.

### Added

- **Device identity.** What a device is: stored evidence, a
  classification by rule with its confidence and reasons, and a person's
  correction above both — which discovery does not overwrite. A server
  that shares storage is no longer called a NAS for that reason alone
  (ADR 0012).
- **Storage**, read on request over SSH: disks and their own health
  verdicts, ZFS pools, md arrays, filesystems, shares. Read-only; an
  unreadable verdict is reported as not determined.
- **Proxmox guests are recognized**, not duplicated, using the
  inventory's hardware and network addresses.
- **A new interface.** One design system; navigation by purpose
  (Overview, Attention, Infrastructure, Topology, Activity); a device
  workspace with tabs; people, invitations and API clients in Settings;
  an account page (ADR 0014).
- **A demonstration network** (`./deploy/trace demo`, or
  `npm run prisma:seed:demo` in development) on documentation
  addresses, for looking at TRACE without a network.
- **Web tests in the repository**: component tests (Vitest) and a
  browser walk-through (Playwright) against a real API and database.
- `SECURITY.md`, `CONTRIBUTING.md`, `docs/KNOWN_LIMITATIONS.md`.

### Changed

- The Monitoring view is gone; its figures are on the Overview and on
  each device. The legacy developer-intelligence page is still at
  `/dev-intel` but is no longer linked.
- Invitation routes take the token in the body
  (`POST /infra/auth/invites/describe`, `POST /infra/auth/invites/accept`).
- Two migrations move data: environments gain an owning organization,
  and a device's provider reference moves out of its notes. Both are
  described in `docs/UPGRADING.md`.

### Not verified

No run on real infrastructure since these changes. Identification has
not been re-tested against the device it previously got wrong.
`docs/KNOWN_LIMITATIONS.md` says what each kind of test does and does
not establish.
