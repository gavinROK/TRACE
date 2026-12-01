# 0008 — Reproducible deployment: one host, containers, files for secrets

Status: **accepted** — built in `deploy/`; verified by the containerised
deployment test (`deploy/test/deployment-test.sh`). Not yet run on the
homelab itself.

## Context

TRACE ran only as a development setup: `npm run dev` twice and a
database from the repository's Compose file. Using it for real needs an
install that can be repeated, upgraded, backed up and restored, that is
only reachable over HTTPS, and that an engineer can bring up without
reading the source.

## Decision

**One origin behind a TLS front end.** Caddy terminates TLS and routes
`/trace-api/*` to the API (prefix stripped) and everything else to the
dashboard. The dashboard is built to call `/trace-api`, so browser, API
and session cookie share one origin: no CORS configuration to get wrong,
`SameSite` cookies work as intended, and there is a single name for
certificates and WebAuthn.

**No plain HTTP.** The front end is the only published port. It uses its
own local CA by default (`tls internal`) or certificates the operator
provides. TRACE does not install its CA into anyone's trust store; it
exports the root and the operator decides.

**Secrets are files, not environment variables.** `./deploy/trace init`
generates the database password, the master key and the MCP service
token into `deploy/secrets/` (0600), and Compose mounts them as secrets.
The API reads the master key through `TRACE_MASTER_KEY_FILE`, which
refuses a file other users can read or write. Nothing secret is in an
image, in `.env`, or in `docker inspect`. `init` never replaces an
existing secret.

**The master key is deliberately outside database backups.** A stolen
backup is then ciphertext. The cost — a restore needs the key from
somewhere else — is stated wherever backups are described, and the
deployment test proves a restore with the same key decrypts and that the
key is absent from the dump.

**Migrations run as their own step.** A one-shot `migrate` service runs
`prisma migrate deploy` and must succeed before the API starts, so the
code never runs against a schema older than it expects, and a failed
migration stops the upgrade instead of half-starting.

**Restore goes through a scratch database.** The dump is checksum-verified,
loaded into `trace_restore`, and swapped in by rename only if it loaded.
A corrupt backup cannot destroy a working database.

**Upgrade = backup, rebuild, migrate, wait for health.** In that order,
by one command.

**Least exposure.** PostgreSQL is not published. The API and dashboard
are reachable only through the front end. Containers run as the
invoking user's uid, not root.

**A separate Compose project** (`trace-server`), so a deployment on a
developer's machine cannot collide with the repository's development
database.

## Consequences

- An install is `init`, edit three settings, `up`.
- Inside a container the API's "local network" is Docker's bridge. That
  made the old rule "TRACE may look at the network it is on" wrong in
  both directions — see ADR 0009, which replaces it with explicitly
  authorized scopes.
- Discovery through NAT cannot see MAC addresses; recorded in
  `deploy/README.md` and the project's working notes.
- One host only. High availability, external PostgreSQL and a hosted
  multi-tenant model are later work; nothing here prevents them (the API
  is stateless apart from in-flight commands, which are reconciled as
  `INTERRUPTED` on restart — ADR 0002).

## Verification

`deploy/test/deployment-test.sh` builds a throwaway install and checks:
install and idempotent `init`; HTTPS with the exported root, refusal
without it, no plain HTTP; security headers; nothing secret in container
configuration; non-root API; first-run setup, `Secure` session cookie;
credential stored encrypted and decryptable; discovery scope
enforcement; recovery after the API is killed and after PostgreSQL
restarts; backup, loss of the database, restore; checksum refusal
leaving the database untouched; upgrade with a prior backup; no pending
migration. This is a containerised deployment test on a development
machine — not a deployment on the target infrastructure.
