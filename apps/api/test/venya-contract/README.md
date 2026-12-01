# venya contract and full-stack suites

Runs TRACE against **venya's real server code** and a **real PostgreSQL**,
instead of against mocks.

    VENYA_SRC=~/venya \
    PG_ADMIN_URL=postgresql://postgres:postgres@127.0.0.1:5432/postgres \
    ./run.sh

Needs: a venya checkout (read-only use — nothing is written to it), `uv`,
and a PostgreSQL whose user may create databases. The script creates —
and drops first, if present — two throwaway databases,
`venya_contract_test` and `trace_stack_test`, and touches nothing else.
Extra arguments are passed to jest (`./run.sh -t "session lifecycle"`).

## What it does

1. Installs venya's own dependencies, at the versions venya pins, into a
   private virtualenv (`.state/`, git-ignored).
2. Runs venya's own Alembic migrations and TRACE's Prisma migrations.
3. Starts venya's real FastAPI server on loopback.
4. Runs two suites:
   - `src/infra/connectors/venya/venya-contract.spec.ts` — TRACE's client,
     transport, session registry and connector against that server.
   - `src/infra/venya/venya-stack.spec.ts` — the real TRACE API over HTTP,
     on the real database, against that server.

Both suites are skipped by a plain `npm test`.

## What it proves, and what it does not

It proves that TRACE's assumptions about venya's client-facing API hold
on the wire, and that the TRACE side works end to end against real
storage: session renewal and its token rotation, concurrency, two TRACE
processes sharing a session, the hard cap, revocation, restart, the
AI/person boundary, approvals, and the database migrations.

It does **not** prove anything that needs a venya executor (none runs —
an executor needs `/dev/kvm`): command execution, secret injection,
redaction. And it does not involve a hardware-key login: `harness.py`
creates the venya session through venya's own `SessionManager`. That is
acceptable only because the database is a throwaway on loopback — the
harness refuses any database whose name doesn't end in `_test`. **Never
point it at a real venya deployment.**

## Constrained environments

Where Prisma's native engines can't be installed, set
`TRACE_STACK_PRISMA_CLIENT` to a client generated with
`engineType = "client"` (plus `@prisma/adapter-pg`), and
`TRACE_STACK_MIGRATE_CMD` to a command that applies
`prisma/migrations/*/migration.sql` to `$DATABASE_URL`. This is how the
suites were first run (2026-11-28, Linux aarch64, PostgreSQL 19, Python
3.14: 32 of 32 passed). Running them on macOS has not been tried.

## Licence note

`harness.py` is TRACE's own code. It imports venya's Python packages from
*your* checkout at run time and contains none of venya's source; venya
itself is under its own licence (BSL 1.1).
