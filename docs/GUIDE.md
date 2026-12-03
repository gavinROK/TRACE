# Guide: discovery, enrolling devices, MCP, troubleshooting

This is reference material written across earlier versions of TRACE.
The mechanics it describes (configuring an MCP client, the SSH and
Proxmox integrations, troubleshooting) are still how they work; where
it disagrees with `README.md`, `docs/adr/` or `docs/UPGRADING.md` about
*policy* — who may do what, what is trusted, what an agent may reach —
those are right and this is out of date.

## Network discovery

Click **Discover My Network** on the Overview page. TRACE detects your
active interface, subnet, and default gateway, shows you exactly what
it's about to scan, and only scans after you confirm. It never scans
outside that subnet, never port-scans (ARP/neighbor-table inspection plus
an optional `nmap -sn` ping sweep only), and never invents a device's
identity — the gateway is labeled a router *candidate*, nothing more,
and a MAC vendor match is labeled a guess. Pick which discovered hosts to
import into inventory; nothing already enrolled is ever duplicated or
deleted by a re-scan.

## Device enrollment

1. Open the Devices view, select (or create) a device.
2. Click **Edit settings** to set its management IP/hostname, port, and
   protocol(s) — or import one straight from network discovery.
3. Add a credential for it from the same panel (SSH: username + password
   or private key; Proxmox: an API token, or username + password;
   SNMPv3: auth/priv keys). It's encrypted immediately and never echoed
   back by any endpoint or shown in the UI again.
4. Click **Test connection** (calls the real `getHealth`), or wait for
   the next scheduled poll (`TRACE_METRICS_POLL_INTERVAL_MS`, default 5
   minutes).

### Proxmox integration — **live-verified against a real Proxmox VE host**

Either an API token (`Datacenter → Permissions → API Tokens` in the
Proxmox web UI — recommended for anything beyond first testing, since a
token can be revoked independently of the account password) or the
account's own username + password works:

```json
{ "label": "beelink-proxmox", "protocol": "PROXMOX_API", "deviceId": "<hypervisor device id>",
  "payload": { "tokenUser": "root@pam", "tokenId": "trace", "tokenSecret": "<secret>" } }
```
```json
{ "label": "beelink-proxmox", "protocol": "PROXMOX_API", "deviceId": "<hypervisor device id>",
  "payload": { "username": "root@pam", "password": "<password>", "allowSelfSigned": true } }
```

Password auth is exchanged for a Proxmox session ticket on every call,
real-tested end to end: ONLINE status, 8 real metrics (CPU/memory/disk/
uptime) collected, and 4 real VMs/containers discovered into inventory
from an actual homelab Proxmox host — all confirmed to persist across a
backend restart. Proxmox's web UI serves a self-signed certificate by
default — TRACE verifies TLS and refuses to connect until you either
install a real certificate or explicitly add `"allowSelfSigned": true`
(a deliberate choice you make, not a default). The Proxmox *node name*
is auto-discovered when there's exactly one (the common single-host
case); a real cluster needs it set explicitly via the device's metadata
to disambiguate. Once enrolled, click **Discover guests** (or
`POST /infra/environments/:id/discovery/proxmox/:hypervisorDeviceId`) to
enumerate its VMs and containers into the topology — a re-run updates
existing ones in place rather than duplicating them.

### venya (optional) — reach machines through an agent instead of a direct connection

If you run [venya](../apps/api/src/infra/connectors/venya/README.md), TRACE
can use its executors as a transport: commands run in venya's sandbox,
and the secrets they need are injected by venya and never reach TRACE.

1. On the machine TRACE runs on, run `venya login` and touch your
   security key.
2. In TRACE: **Settings → venya → Connect**. TRACE adopts that session
   server-side — nothing is pasted, and the token never passes through
   the browser.
3. venya's executors appear as devices. Test them, run the `os_info`
   diagnostic, or open the Console.

A venya session ends after a few hours (venya's rule, four by default).
TRACE then shows **Session expired** and waits for you to repeat steps
1–2; it cannot renew the session itself. An AI assistant or MCP client
can see venya's status but can never connect or disconnect it.
**Not yet verified against a live venya deployment.**

### SSH configuration

```json
{ "label": "beelink-ssh", "protocol": "SSH", "deviceId": "<device id>",
  "payload": { "username": "gavin", "privateKey": "<PEM private key>" } }
```

The first successful connection to a host records its SSH host-key
fingerprint (trust-on-first-use, in-memory for the life of the process —
see `docs/ARCHITECTURE.md` "Known limitations"). Pin a fingerprint
explicitly via `hostKeyFingerprint` in the payload if you want that
checked from the very first connection instead.

## The map: arranging the topology

**Topology** draws your devices as a tree where TRACE has a record of
what hangs off what, and in boxes by network where it has none. On its
own TRACE records only what a hypervisor reports about its guests — it
does not find out how your switches and servers are wired. You tell it.

- **Say what is plugged into what.** Hover a device: a dot appears on
  its right edge. Drag the dot onto the device that is plugged into it
  (drag from the switch onto the server). Or use **Connect devices** and
  pick the two from lists. The line is recorded as *drawn by a person*.
- **Take one back.** Click the line and choose **Remove connection**, or
  remove it from the list in **Connect devices**. Lines TRACE read from
  a device cannot be removed by hand; they go when the device stops
  reporting them.
- **Move things.** Drag a device anywhere. It stays there, for everyone
  who can see the environment. **Tidy up** forgets every place and lays
  the map out again.
- **Fold a branch.** The small counter under a device hides or shows
  what hangs off it. Folding is only how you are looking at the map; it
  is not saved and nobody else sees it.

How a line is drawn says where it came from: solid blue was read from a
device, dashed was concluded by TRACE, solid grey was drawn by a person.
Operators and admins arrange the map; viewers read it. A program — an
AI client included — reads the map, with where each line came from, and
cannot change it.

## Connecting Claude (MCP)

TRACE's primary AI integration path — no Anthropic API key needed, works
with your existing Claude Desktop or Claude Code. (TRACE's *native* chat
assistant, in Settings, is the separate optional path that does need
your own Anthropic API key — see "Two AI integration surfaces" in
`docs/ARCHITECTURE.md`.)

1. In TRACE, open **Settings → Integrations** and choose **Connect a
   client**. Pick the client, the environments it may see, and what it
   may do. *Read only* is the default and the right place to start.
2. TRACE shows one command. Copy it and run it in a terminal on the
   computer Claude is on (macOS or Linux; Windows steps are in
   [`packages/mcp-server/README.md`](../packages/mcp-server/README.md)).
3. Quit and reopen Claude Desktop (Claude Code picks it up on its next
   start), then ask Claude to list your TRACE environments.

You do not need to know TRACE's address, find a token, trust a
certificate by hand, build anything or edit JSON: the command carries
what is needed, the bridge is downloaded from your own TRACE, and your
client's configuration is copied aside before one entry is added to it.
The page shows the connection turn to *connected* when it works.

What a connection may do is decided in TRACE, not in Claude:

- A **read-only** connection sees devices, topology and recorded status
  in the environments it was given. It cannot run, check, propose or
  change anything.
- A **read, check and propose** connection can also ask TRACE to check a
  device and can *propose* commands and changes. A proposal never runs
  by itself: it waits under Attention for a person to approve, and the
  connection that proposed it cannot approve it.
- No connection can approve anything, accept a host's identity, read or
  enroll a credential, or use venya's session.

Access lasts 90 days. **Connect again** on the connection gives a new
command that renews it; **Revoke** ends it at once. A connection that is
no longer in use — revoked, expired, or never connected — can be removed
from the list with **Delete**; one that still works has to be revoked
first.

If something does not work, the connect command says which stage failed
and why (address, certificate, token, version). Later, run the `check`
line it printed. The kinds of failure and what each means are in
[`packages/mcp-server/README.md`](../packages/mcp-server/README.md).

Installs from before 0.11 may still be using one shared token for every
client. It keeps working until you turn it off; Settings → Integrations
says when it is on. See `docs/UPGRADING.md`.

**Temporary credential enrollment (v0.5, disabled by default)**: Claude
can ask to enroll a credential (`trace_request_credential_enrollment`),
but it never receives, sends, or stores the secret itself — the tool
only requests a 5-minute window; a human approves it from TRACE's
dashboard (Settings → Pending approvals), and only then can they type
the credential straight into the device's own panel. This capability
is off until you explicitly opt in:
```
TRACE_CREDENTIAL_ENROLLMENT_ENABLED=true
```
Without it, the proposing call fails immediately with a clear message
and creates nothing — not even a pending action. See
[`docs/ARCHITECTURE.md`](ARCHITECTURE.md)'s "Temporary credential
enrollment" section for the full flow and why the secret can never
reach this conversation.

**Device onboarding orchestration (v0.6)**: ask Claude "set up my
router" and it can run the whole chain itself: `trace_onboard_device`
(probes a curated set of management ports, imports/dedupes the device,
sets protocol candidates a connector actually exists for — one human
approval, bound to the exact IP/name/category proposed) →
`trace_request_credential_enrollment` if nothing's enrolled yet (same
v0.5 flow above — the secret still only ever goes in through TRACE's
own device panel) → `trace_verify_device_onboarding` (no approval
needed; runs a real connectivity test and only marks the device
`ENROLLED` — which is what makes TRACE's scheduled polling start
covering it — once that test actually succeeds). Two honest limits,
not glossed over: an open port is only ever a *hint* toward a protocol
to try, never a claim it's supported (SSH is never assumed from port
22 alone); and TRACE still has no alert-threshold engine, so "monitoring
configured" means "scheduled health/metric polling is now running,"
not "thresholds are set." See `docs/ARCHITECTURE.md`'s "Device
onboarding orchestration" section for the full design, including a
real pre-existing gap this work fixed: `MetricsSchedulerService` only
ever polled devices with `enrollmentStatus: ENROLLED`, but nothing in
TRACE set that status before v0.6 — scheduled polling was silently
dead for every device, onboarded or hand-configured, until now.

## Security model

- **Credentials** are AES-256-GCM encrypted before they ever reach
  Postgres. On macOS, the encryption key lives in your login Keychain
  (generated automatically on first run) — never in the database, never
  in a file this repo could commit. Set `TRACE_MASTER_KEY` only for
  CI/test or a non-macOS deployment (see `apps/api/.env.example`).
- **Auth**: one operator account (password + optional WebAuthn/YubiKey),
  session cookies, and a single fixed service token for the MCP server —
  no other way in. See `docs/ARCHITECTURE.md` "Security model" for the
  exact guard logic.
- **Policy**: destructive actions (stopping/rebooting a VM, running a
  command against more than one device) require an explicit
  `confirm: true`; read-only operations don't need it.
- Full detail, including what's deliberately *not* built yet (persisted
  host-key pinning, credential rotation, a remote access gateway): see
  `docs/ARCHITECTURE.md` "Known limitations".
- The optional ZimaBoard gateway (for reaching your homelab from outside
  your home network) is **documented, not built** — see
  `docs/ARCHITECTURE.md`. No router or ZimaBoard configuration was
  touched automatically.

## Development commands

```bash
npm run dev         # apps/web's dev server (apps/api: cd apps/api && npm run dev)
npm run build       # production build of every workspace
npm run lint        # ESLint across every workspace
npm run typecheck   # tsc --noEmit across every workspace
npm run test        # Jest across every workspace with tests
```

Each fans out via `--workspaces --if-present`, so adding a workspace with
matching scripts needs no root-level change.

## Troubleshooting

- **`npm run dev` for the backend returns 500s with "Cannot read
  properties of undefined"** on routes that look fine at startup: `tsx
  watch`'s esbuild-based transform doesn't reliably emit
  `emitDecoratorMetadata`, so some constructor-injected services come
  back `undefined`. Build and run the compiled server instead:
  `npm run build && npm run start` (or `node dist/main.js`) — confirmed
  this fixes it by comparing the exact same request against both.
- **`next build` fails with a Turbopack panic** ("binding to a port...
  Operation not permitted"): reproduced on two different machines with
  this Next.js version (16.4.2), including a real (non-sandboxed) Mac —
  this looks like a genuine Turbopack/macOS compatibility issue in this
  release, not an environment quirk. **Use `next build --webpack`** as
  the reliable local build; it produces the identical app. If you'd
  rather chase the Turbopack bug, a stale `.next` cache or another
  `next dev` instance holding Next.js's project-wide dev-server lock are
  the other usual suspects — `rm -rf apps/web/.next` and stop any other
  `next dev` first.
- **Network discovery finds live hosts via nmap but never any MAC
  address or vendor guess**, even though `arp -a` shows rich data when
  you run it yourself in Terminal: confirmed live that `arp -a` returns
  completely empty output when invoked from Node specifically (not from
  an interactive shell) — almost certainly macOS's "Local Network"
  privacy permission gating ARP visibility per requesting binary. Check
  **System Settings → Privacy & Security → Local Network** and ensure
  the app you're running TRACE's backend from (Terminal, or whichever
  app launched `node`) is enabled; if it isn't listed, running the
  backend once from a normal interactive Terminal session (not a
  background/headless process) is what gives macOS the opportunity to
  show the permission prompt. Discovery still works without this — it
  just can't suggest "likely NETGEAR switch" from a MAC prefix until
  it's granted.
- **`node dist/main.js` fails with "No driver (HTTP) has been
  selected... install @nestjs/platform-express"** even though it's
  installed: an npm workspace hoisting split across `node_modules`
  trees — see `docs/ARCHITECTURE.md` "Known limitations" for the exact
  fix (declaring the affected `@nestjs/*` packages in the root
  `package.json`). Already fixed in this repo; documented in case a
  future dependency change reintroduces it.
- **Database connection errors on startup**: confirm
  `docker compose up -d postgres` is running and `apps/api/.env`'s
  `DATABASE_URL` matches `docker-compose.yml` (port 5433, not 5432, to
  avoid clashing with any other local Postgres).

## Continuous integration

Every pull request runs lint, type-check, and a production build via
[`.github/workflows/ci.yml`](../.github/workflows/ci.yml).

## Security principles

- No credentials are ever placed in frontend code, logged, or returned by
  any API response — they live encrypted in the database and decrypted
  only just-in-time, inside the specific connector call that needs them.
- Infrastructure discovery only ever touches what the operator explicitly
  asks it to (an IP, a CIDR range, an enrolled hypervisor) — TRACE never
  invents a target to scan.
- GitHub/third-party integrations must be explicitly authorized by the
  organization; no credentials, private message content, or browser
  activity are collected.

## License

[MIT](../LICENSE)

## Contributing

See [`CONTRIBUTING.md`](../CONTRIBUTING.md), and
[`docs/ARCHITECTURE.md`](ARCHITECTURE.md) for the current architecture
and known limitations.
