#!/bin/sh
# Turns the deployment's secret FILES into what the API reads, inside
# this process only — nothing secret is in the image, the compose file
# or `docker inspect`.
set -eu

read_secret() {
  [ -r "$1" ] || return 1
  tr -d '\r\n' < "$1"
}

if [ -z "${DATABASE_URL:-}" ]; then
  password_file="${POSTGRES_PASSWORD_FILE:-/run/secrets/postgres_password}"
  if ! password="$(read_secret "$password_file")" || [ -z "$password" ]; then
    echo "trace-api: cannot read the database password secret ($password_file)" >&2
    exit 1
  fi
  export DATABASE_URL="postgresql://${POSTGRES_USER:-trace}:${password}@${POSTGRES_HOST:-postgres}:${POSTGRES_PORT:-5432}/${POSTGRES_DB:-trace}?schema=public"
  unset password
fi

if [ -z "${TRACE_MCP_SERVICE_TOKEN:-}" ] && [ -n "${TRACE_MCP_SERVICE_TOKEN_FILE:-}" ] && [ -r "$TRACE_MCP_SERVICE_TOKEN_FILE" ]; then
  TRACE_MCP_SERVICE_TOKEN="$(read_secret "$TRACE_MCP_SERVICE_TOKEN_FILE")"
  export TRACE_MCP_SERVICE_TOKEN
fi

cd /repo/apps/api
case "${1:-serve}" in
  migrate) exec npx --no-install prisma migrate deploy ;;
  migrate-status) exec npx --no-install prisma migrate status ;;
  serve) exec node dist/main.js ;;
  *) exec "$@" ;;
esac
