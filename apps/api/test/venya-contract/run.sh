#!/usr/bin/env bash
# Runs TRACE's venya contract suite and full-stack suite against venya's
# REAL server code and a real PostgreSQL. See README.md in this folder.
#
#   VENYA_SRC=~/venya PG_ADMIN_URL=postgresql://postgres:postgres@127.0.0.1:5432/postgres ./run.sh
#
# It creates (and drops, if they exist) two throwaway databases:
# venya_contract_test and trace_stack_test. Nothing else is touched.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
API="$(cd "$HERE/../.." && pwd)"
VENYA_SRC="${VENYA_SRC:-$HOME/venya}"
PG_ADMIN_URL="${PG_ADMIN_URL:?set PG_ADMIN_URL to a PostgreSQL URL whose user may create databases}"
PORT="${VENYA_CONTRACT_PORT:-18080}"
STATE="${VENYA_CONTRACT_STATE:-$HERE/.state}"
PY="$STATE/venv/bin/python"
HARNESS="$HERE/harness.py"

command -v uv >/dev/null || { echo "uv is required: https://docs.astral.sh/uv/" >&2; exit 1; }
[ -f "$VENYA_SRC/venya-core-requirements.txt" ] || { echo "VENYA_SRC ($VENYA_SRC) is not a venya checkout" >&2; exit 1; }

base="${PG_ADMIN_URL%/*}"
export HARNESS_ADMIN_URL="$PG_ADMIN_URL"
export HARNESS_DB_URL="$base/venya_contract_test"
export HARNESS_STATE="$STATE" HARNESS_PORT="$PORT" VENYA_SRC
TRACE_DB_URL="$base/trace_stack_test"

echo "== venya's own dependencies, at the versions venya pins (Python 3.14) =="
mkdir -p "$STATE"
[ -x "$PY" ] || uv venv --quiet --python 3.14 "$STATE/venv"
( cd "$VENYA_SRC" && uv pip install --quiet --python "$PY" -r venya-core-requirements.txt )

echo "== throwaway databases =="
( cd "$VENYA_SRC" && "$PY" "$HARNESS" create-databases venya_contract_test trace_stack_test )
( cd "$VENYA_SRC" && "$PY" "$HARNESS" migrate >/dev/null )
if [ -n "${TRACE_STACK_MIGRATE_CMD:-}" ]; then
  ( cd "$API" && DATABASE_URL="$TRACE_DB_URL" bash -c "$TRACE_STACK_MIGRATE_CMD" )
else
  ( cd "$API" && DATABASE_URL="$TRACE_DB_URL" npx prisma migrate deploy >/dev/null )
fi

echo "== venya core (its real server), on 127.0.0.1:$PORT =="
( cd "$VENYA_SRC" && exec "$PY" "$HARNESS" serve ) > "$STATE/server.log" 2>&1 &
SERVER=$!
trap 'kill "$SERVER" 2>/dev/null || true' EXIT
for _ in $(seq 1 120); do
  curl -fs -m 2 -o /dev/null "http://127.0.0.1:$PORT/api/v1/health" && break
  kill -0 "$SERVER" 2>/dev/null || { echo "venya did not start:" >&2; tail -30 "$STATE/server.log" >&2; exit 1; }
  sleep 0.5
done

echo "== TRACE suites =="
cd "$API"
VENYA_CONTRACT_URL="http://127.0.0.1:$PORT" \
VENYA_CONTRACT_PY="$PY" VENYA_CONTRACT_HARNESS="$HARNESS" VENYA_CONTRACT_SRC="$VENYA_SRC" \
TRACE_STACK_DATABASE_URL="$TRACE_DB_URL" \
  npx jest src/infra/connectors/venya/venya-contract.spec.ts src/infra/venya/venya-stack.spec.ts --runInBand --forceExit "$@"
