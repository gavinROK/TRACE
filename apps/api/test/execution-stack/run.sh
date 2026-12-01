#!/usr/bin/env bash
# Runs TRACE's full-stack integration suites:
#
#   1. the SSH connector against a REAL OpenSSH server;
#   2. the full TRACE API on a REAL PostgreSQL database, sending real
#      commands to that server (execution integrity); and
#   3. the same API and database, asked by every kind of caller for
#      every route (who may see and do what).
#
# Needs: a PostgreSQL you can create a database on, and an sshd binary.
# It creates/uses ONE database, trace_exec_stack_test, and starts
# throwaway sshd processes on loopback (unprivileged, their own keys,
# their own temp directories). Nothing else is touched.
#
#   PG_ADMIN_URL   postgresql://user[:pass]@host:port/postgres   (required)
#   TRACE_SSHD_BIN path to sshd            (default: /usr/sbin/sshd)
#
#   TRACE_STACK_MIGRATE_CMD    how to apply migrations (default: npx prisma migrate deploy,
#                              which also creates the database if it does not exist)
#   TRACE_STACK_PRISMA_CLIENT  an alternative generated Prisma client (see src/testing/stack.testing.ts)
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
API="$(cd "$HERE/../.." && pwd)"
: "${PG_ADMIN_URL:?set PG_ADMIN_URL to a PostgreSQL admin URL, e.g. postgresql://postgres@127.0.0.1:5432/postgres}"
SSHD="${TRACE_SSHD_BIN:-/usr/sbin/sshd}"
[ -x "$SSHD" ] || { echo "sshd not found at $SSHD — set TRACE_SSHD_BIN" >&2; exit 1; }

base="${PG_ADMIN_URL%/*}"
DB_URL="$base/trace_exec_stack_test"

cd "$API"
if [ -n "${TRACE_STACK_MIGRATE_CMD:-}" ]; then
  DATABASE_URL="$DB_URL" bash -c "$TRACE_STACK_MIGRATE_CMD"
else
  DATABASE_URL="$DB_URL" npx prisma migrate deploy >/dev/null
fi

# The bridge the API hands to MCP clients: built here so the end-to-end connection test runs it for real.
( cd "$API/../.." && npm run --silent bundle --workspace packages/mcp-server >/dev/null )

TRACE_SSHD_BIN="$SSHD" \
TRACE_STACK_DATABASE_URL="$DB_URL" \
  npx jest src/infra/connectors/ssh/ssh-connector.sshd.spec.ts src/infra/execution-stack.spec.ts src/infra/access-stack.spec.ts --runInBand --forceExit "$@"
