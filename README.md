# TRACE

**One place to see, understand and administer the machines on a network
you run** — servers, virtual machines, hypervisors, storage, switches,
printers — without handing your credentials to an AI or to anyone else.

TRACE discovers what is on the networks you authorize, works out what
each device is and shows its evidence, asks you for the least it needs
to manage a device, and then lets you — or an AI assistant you approve
one action at a time — check it, read from it, and run commands on it.
It is self-hosted and open source (MIT). This repository is the
community edition, in alpha. Paid plans, when they exist, will add
features that are not part of this repository; what is here stays MIT.

![The infrastructure list: what each device is, and how sure TRACE is](docs/screenshots/infrastructure.png)

> **Status: 0.10.0 release candidate.** Tested in containers and against
> real PostgreSQL and SSH; **not yet run on a production network**. See
> [what has been verified](#what-has-been-verified).

## What it does

- **Discovery inside the lines you draw.** Only the ranges you list are
  ever looked at. No password guessing, no scanning beyond scope.
- **Says what a device is — and how it knows.** A conclusion, a
  confidence, the reasons, and the observations underneath. A server
  that shares storage is not called a NAS; a device that says nothing
  stays "Unknown". What you correct stays corrected.
- **Asks for the minimum.** For each device, one next step: look at it,
  accept its identity, give it a credential. Nothing is presented to a
  host whose identity nobody accepted.
- **Credentials stay put.** Encrypted at rest, never returned by any
  API, never shown to a language model or an MCP client.
- **People and programs get only what they are given.** Roles per
  environment (Viewer, Operator, Admin); a token per program, limited
  to chosen environments and capabilities. Enforced by the server.
- **AI with a person in the loop.** Connect Claude Desktop or Claude
  Code from Settings with one command — read-only unless you say
  otherwise — or use the optional built-in assistant. Either can look
  and propose; anything that changes a machine waits for your approval,
  which is bound to exactly what would run.
- **A record of everything** done, refused or approved, and by whom.

| | |
|---|---|
| ![Overview](docs/screenshots/overview.png) | ![A device: what it is, and why](docs/screenshots/device.png) |
| ![People and access](docs/screenshots/people.png) | ![Attention: what is waiting on a person](docs/screenshots/attention.png) |

Screenshots are of the demonstration network — invented devices on
documentation addresses — taken from the running application by its
browser tests.

## Quick start

You need Docker with the Compose plugin, `openssl` and `bash`.

```sh
git clone https://github.com/gavinROK/TRACE.git && cd TRACE
./deploy/trace init          # writes deploy/.env and generates the keys
$EDITOR deploy/.env          # the hostname, and the networks TRACE may look at
./deploy/trace up            # builds, migrates, starts; prints the address
```

Open the address (by default `https://localhost:8443`), create the first
account, and go to **Infrastructure → Discover**. HTTPS is not optional;
[`deploy/README.md`](deploy/README.md) covers certificates, backups,
upgrades and what discovery can see from inside a container.

To look around without a network of your own, add the demonstration
network — invented devices on documentation addresses:
`./deploy/trace demo` (in development:
`npm run prisma:seed:demo --workspace apps/api`).

## What has been verified

Different kinds of test establish different things. None of them is a
production network.

| What | How it was established |
|---|---|
| Logic of the API | Unit tests, database mocked |
| Commands, credentials, host identity, approvals, roles, tokens | The real API against a real PostgreSQL and a real OpenSSH server |
| Install, HTTPS, backup, restore, upgrade | The real containers, installed by the operator script |
| The interface | Component tests in a simulated browser, and a walk-through in a real browser against a real API and database |
| Identification | Unit tests of the rules; a demonstration network that is data, not machines |
| Proxmox | One real Proxmox VE host, earlier; later additions against recorded responses |
| Security keys | Unit tests only — never a physical key |

What does not work yet is in
[`docs/KNOWN_LIMITATIONS.md`](docs/KNOWN_LIMITATIONS.md).

## Development

Node.js 22 and PostgreSQL 16.

```sh
npm install
cp apps/api/.env.example apps/api/.env && $EDITOR apps/api/.env
(cd apps/api && npx prisma migrate dev)
npm run dev --workspace apps/api      # API on :4000
npm run dev --workspace apps/web      # interface on :3000
```

```sh
npm run lint && npm run typecheck
npm test --workspace apps/api             # unit tests
npm test --workspace packages/mcp-server
npm test --workspace apps/web             # component tests
```

The suites that need real services — PostgreSQL and SSH, the containers,
a browser — are described in [`CONTRIBUTING.md`](CONTRIBUTING.md).

| Path | What |
|---|---|
| `apps/api` | The server: NestJS, Prisma, PostgreSQL |
| `apps/web` | The interface: Next.js, React, Tailwind |
| `packages/mcp-server` | The MCP server for Claude Code and Claude Desktop |
| `deploy` | Containers, the operator script, the deployment test |
| `docs` | Architecture, decision records, upgrade notes, known limitations |

## Documentation

- [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) — how it is built, and the security model
- [`docs/adr/`](docs/adr/README.md) — the decisions, one per file, with what was rejected and why
- [`docs/GUIDE.md`](docs/GUIDE.md) — enrolling devices, Proxmox, SSH, MCP configuration, troubleshooting
- [`docs/UPGRADING.md`](docs/UPGRADING.md) · [`CHANGELOG.md`](CHANGELOG.md) · [`docs/KNOWN_LIMITATIONS.md`](docs/KNOWN_LIMITATIONS.md) · the project's working notes

## Optional integrations

- **venya** — agent-based execution in a sandbox, with secrets that never
  reach TRACE. Optional; TRACE works without it. venya is a separate
  project under its own licence (Business Source License 1.1); TRACE
  talks to a venya server you install and does not include it.
- **Claude over MCP** needs no API key: it uses the Claude client you
  already have. Settings → Integrations → Connect a client; see
  [`docs/GUIDE.md`](docs/GUIDE.md#connecting-claude-mcp).
- **The built-in assistant** uses your own Anthropic API key.

The repository also contains an earlier, separate feature — a
developer-activity graph at `/dev-intel` — which is not part of the
infrastructure product and is not linked from it.

## Security

Please report vulnerabilities privately — see [`SECURITY.md`](SECURITY.md).

## Licence

[MIT](LICENSE). Contributions are welcome under the same terms —
[`CONTRIBUTING.md`](CONTRIBUTING.md).
