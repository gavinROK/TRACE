# Running TRACE as a server

This directory turns a checkout of TRACE into a running, HTTPS-only
installation on one machine: PostgreSQL, the API, the web dashboard and
a TLS front end, each in a container, started and looked after with one
script. It is what you use for a homelab or a self-hosted install. For
working *on* TRACE, use the development setup in the repository README —
this does not replace or touch it (it runs as a separate Compose project,
`trace-server`, with its own database).

venya is not needed. TRACE manages devices directly over SSH, the
Proxmox API and SNMPv3; venya is an optional execution provider you can
connect later.

## What you need

- Docker with the Compose plugin (`docker compose version`)
- `openssl` and `bash` (any Linux, or macOS)
- about 2 GB of free disk for the images

## Install

```sh
./deploy/trace init     # creates deploy/.env and deploy/secrets/ — safe to run again, never replaces a key
$EDITOR deploy/.env     # hostname, port, and the networks TRACE may look at (see below)
./deploy/trace up       # builds, migrates the database, starts everything, waits until healthy
```

`up` prints the address, by default `https://localhost:8443`. Open it,
create the first operator account (the first visit is the only time this
is offered), add a security key under your account if you have one, and
you are in.

### Three settings worth a minute

| Setting | What it is | Default |
|---|---|---|
| `TRACE_HOSTNAME` | The name people type in the browser. The certificate is issued for it, and passkeys are bound to it — choose it before enrolling a security key. | `localhost` |
| `TRACE_BIND` | `0.0.0.0` to be reachable from the network, `127.0.0.1` for this machine only. | `0.0.0.0` |
| `TRACE_DISCOVERY_SCOPES` | The networks TRACE may look at when discovering and onboarding devices: comma-separated CIDR ranges, e.g. `192.168.0.0/24`. **Empty means none** — discovery stays off until you name one. | empty |

`init` prints the network this machine is on as a suggestion; it does
not authorize it for you. TRACE never scans, probes or onboards anything
outside the ranges you list, whoever asks — a person, the API, or an AI
agent. One scan covers at most 1,024 addresses.

After changing `deploy/.env`, run `./deploy/trace up` again.

## HTTPS

There is no plain-HTTP mode. Two ways to get a certificate:

**TRACE's own local CA (default, `TRACE_TLS=internal`).** The front end
issues itself a certificate from a CA it creates on first start. Browsers
do not know that CA, so they warn until you trust it:

```sh
./deploy/trace ca trace-local-ca.crt    # writes the CA's root certificate (public, not a secret)
```

Import that file as a trusted root on the machines you browse from
(macOS: Keychain Access → System → import, then "Always Trust"; Windows:
"Trusted Root Certification Authorities"; Linux: your distribution's
`update-ca-certificates`/`trust anchor`; Firefox keeps its own list under
Settings → Certificates). Trusting a root is a decision for you to make
on each machine — nothing here does it for you. The CA lives in the
`caddy_data` volume: removing volumes creates a new CA, and you would
export and trust the new root again.

**Your own certificate.** Put `fullchain.pem` and `privkey.pem` in
`deploy/certs/` and set

```
TRACE_TLS=/certs/fullchain.pem /certs/privkey.pem
```

Use this for a certificate from your internal CA or a public one.
`TRACE_HOSTNAME` must be a name the certificate covers.

## Looking around without a network

```sh
./deploy/trace demo
```

adds an environment called **Demo Lab**: nine invented devices on
addresses reserved for documentation (192.0.2.0/24), in the state a
network is in straight after discovery — seen, identified as far as the
evidence goes, and not signed in to. Nothing in it is real and nothing
TRACE does to it reaches a real machine.

An environment cannot yet be removed from the interface, so on an
install you mean to keep, add it knowing it will stay in the list.

## Day to day

```sh
./deploy/trace status    # containers, their health, the API's readiness and version
./deploy/trace logs      # the last 200 lines of every service (logs -f api  follows one)
./deploy/trace down      # stop. Data stays.
./deploy/trace up        # start again
```

Every container restarts by itself if its process dies and after a
reboot (once Docker starts). The API reports ready only when it can
reach the database; the front end only sends traffic to a ready API.

## Connecting Claude

Sign in, open **Settings → Integrations**, choose **Connect a client**,
and run the one command it shows on the computer Claude is on. The
command already contains this install's address
(`https://<host>:<port>/trace-api` — the API's own port is not
published) and, when the proxy uses its own certificate authority, that
authority's certificate; every connection it makes is verified. Nothing
on the server needs editing, and no token is copied by hand.

The shared token in `secrets/mcp_service_token` is from before
connections existed. A new install refuses it
(`TRACE_MCP_SHARED_TOKEN=off` in `.env`); an install upgraded from an
earlier version keeps honouring it until you add that line and run
`./deploy/trace up`. Do that once your clients are connected the new
way.

If a client on another computer cannot reach the install, the usual
reasons are the ones under "Three settings worth a minute": the install
is bound to this machine only (`TRACE_BIND`), or its certificate names a
hostname the other computer does not use for it (`TRACE_HOSTNAME`). The
connect command says which.

## Backups

```sh
./deploy/trace backup              # writes deploy/backups/trace-<version>-<time>.dump, plus .sha256 and .json
./deploy/trace backup /mnt/nas     # …or into a directory you name
./deploy/trace restore deploy/backups/trace-<version>-<time>.dump
```

A backup is a complete dump of the database, a checksum of it, and a
small manifest (version, time, migrations applied). `restore` refuses a file whose checksum
does not match, loads the dump into a scratch database first, and only
swaps it in once it loaded cleanly — a bad backup cannot take a working
install down with it.

**The master key is not in the backup, on purpose.** Every stored
credential is encrypted with `deploy/secrets/trace_master_key`. A
database backup without that key restores everything except the ability
to decrypt credentials, and nobody can recover the key for you. Keep one
copy of it somewhere that is not this machine and not next to the
backups — a password manager, or paper in a safe. Do the same for
`postgres_password` if you want to restore onto a fresh machine without
re-initialising.

To move to another machine: copy `deploy/.env` and `deploy/secrets/`
across (securely), run `./deploy/trace up`, then `restore` your latest
backup.

## Upgrades

```sh
git pull
./deploy/trace upgrade
```

`upgrade` takes a backup first, records the new version, rebuilds the
images, applies any pending database migrations before the new API
starts, and waits until everything is healthy. If a migration fails the
API does not start on a half-migrated database; restore the backup it
just took and report the failure. Version-specific notes are in
`docs/UPGRADING.md`.

## What is running

| Service | Does | Reachable from |
|---|---|---|
| `caddy` | Terminates TLS; sends `/trace-api/*` to the API and everything else to the dashboard; sets security headers | the network, on `TRACE_HTTPS_PORT` |
| `web` | The dashboard | `caddy` only |
| `api` | The TRACE API; runs as an unprivileged user | `caddy` only |
| `migrate` | Applies database migrations, then exits | — |
| `postgres` | The database, on a named volume | `api` only — never published to the host |

Secrets are files in `deploy/secrets/` (mode 0600), handed to containers
as Compose secrets. They are not environment variables, so they do not
appear in `docker inspect`, and they are not in the images.

## Discovery from inside a container

The API runs on Docker's bridge network, which changes how discovery
sees your LAN:

- Hosts are found by checking which addresses accept or refuse a
  connection on a few common ports. A host that silently drops
  everything is not seen. Add such a device by hand.
- Hardware (MAC) addresses and vendor guesses are not available — the
  LAN's neighbour table is not visible through NAT.
- Docker's own networks are never scanned or onboarded, because they are
  not in `TRACE_DISCOVERY_SCOPES` unless you put them there.

## Testing the deployment

```sh
./deploy/test/deployment-test.sh
```

builds a throwaway copy of all of the above (its own project name, port
18443, temporary directory), and checks installing, HTTPS, what is and
is not exposed, storing a credential, discovery scope enforcement,
recovery from a killed API and a restarted database, backup and restore
after losing the database, and an upgrade — then removes it. It does not
touch a real install.

## Removing it

```sh
./deploy/trace down                    # stop, keep data
./deploy/trace down -v                 # stop and DELETE the database and the local CA
```

`deploy/.env`, `deploy/secrets/` and `deploy/backups/` are ordinary
files; delete them yourself when you are sure.

## When something is wrong

- **"not initialised"** — run `./deploy/trace init`.
- **The browser warns about the certificate** — trust the exported CA
  root, or supply your own certificate (above).
- **A security key will not enroll or sign in** — passkeys are bound to
  the exact name and port in the address bar. Open TRACE at
  `https://<TRACE_HOSTNAME>:<port>`, not by IP address.
- **Discovery says no network is authorized** — set
  `TRACE_DISCOVERY_SCOPES` in `deploy/.env` and run `./deploy/trace up`.
- **`up` times out** — `./deploy/trace status`, then
  `./deploy/trace logs api`. The API stays not-ready while it cannot
  reach the database.
