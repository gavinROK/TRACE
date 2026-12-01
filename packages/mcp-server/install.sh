#!/bin/sh
# TRACE — connect an MCP client on this computer (Claude Desktop, Claude
# Code, …) to a TRACE installation.
#
# This script is served by the installation it connects to, and is run by
# the one command TRACE shows under Settings → Integrations. It:
#   1. finds Node.js on this computer (it is not asked for);
#   2. downloads the bridge that installation serves, over a verified
#      connection, and checks it against the digest the server states;
#   3. hands over to the bridge, which exchanges the setup code for this
#      connection's access, checks that it works, and adds it to the
#      client's configuration — after copying that configuration aside.
#
# It never turns certificate verification off, never prints a token, and
# changes nothing outside ~/.trace and the client's own configuration.
set -eu

die() { printf 'trace: %s\n' "$*" >&2; exit 1; }

URL="" CODE="" CACERT="" CLIENT="" NAME="" DIR=""
while [ $# -gt 0 ]; do
  case "$1" in
    --url) URL="${2:-}"; shift 2 ;;
    --code) CODE="${2:-}"; shift 2 ;;
    --cacert) CACERT="${2:-}"; shift 2 ;;
    --client) CLIENT="${2:-}"; shift 2 ;;
    --name) NAME="${2:-}"; shift 2 ;;
    --dir) DIR="${2:-}"; shift 2 ;;
    -h|--help) sed -n '2,16p' "$0" 2>/dev/null | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) die "unknown option: $1" ;;
  esac
done
[ -n "$URL" ] && [ -n "$CODE" ] || die "this needs --url and --code. Copy the whole command from TRACE: Settings → Integrations → Connect a client."
URL="${URL%/}"
[ -z "$CACERT" ] || [ -r "$CACERT" ] || die "the certificate authority file is not readable: $CACERT"
command -v curl >/dev/null 2>&1 || die "curl is needed and was not found on this computer."

# --- Node.js: found, not asked for -------------------------------------
usable() { [ -x "$1" ] && "$1" -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 18 ? 0 : 1)' >/dev/null 2>&1; }
find_node() {
  found="$(command -v node 2>/dev/null || true)"
  for candidate in "$found" /opt/homebrew/bin/node /usr/local/bin/node /usr/bin/node "$HOME/.volta/bin/node" "$HOME/.asdf/shims/node" "$HOME/.nodenv/shims/node" "$HOME/.local/bin/node"; do
    if [ -n "$candidate" ] && usable "$candidate"; then printf '%s' "$candidate"; return 0; fi
  done
  # Version managers keep one directory per version. The last usable one is the newest.
  best=""
  for candidate in "$HOME"/.nvm/versions/node/*/bin/node "$HOME"/.local/share/fnm/node-versions/*/installation/bin/node "$HOME/Library/Application Support/fnm/node-versions"/*/installation/bin/node "$HOME"/.fnm/node-versions/*/installation/bin/node "$HOME"/.local/share/mise/installs/node/*/bin/node; do
    if usable "$candidate"; then best="$candidate"; fi
  done
  [ -n "$best" ] && { printf '%s' "$best"; return 0; }
  return 1
}
NODE="$(find_node)" || die "Node.js 18 or newer runs the connection, and none was found on this computer. Install it (https://nodejs.org, or your package manager), then run the same command again."

sha256() {
  if command -v shasum >/dev/null 2>&1; then shasum -a 256 "$1" | cut -d' ' -f1
  elif command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d' ' -f1
  else openssl dgst -sha256 -r "$1" | cut -d' ' -f1
  fi
}

# --- the bridge this installation serves, over a verified connection ----
WORK="$(mktemp -d "${TMPDIR:-/tmp}/trace-mcp.XXXXXX")"
trap 'rm -rf "$WORK"' EXIT INT TERM

status=0
if [ -n "$CACERT" ]; then
  curl -fsS --max-time 120 --cacert "$CACERT" -D "$WORK/headers" -o "$WORK/trace-mcp.cjs" "$URL/infra/mcp/bridge.cjs" 2>"$WORK/error" || status=$?
else
  curl -fsS --max-time 120 -D "$WORK/headers" -o "$WORK/trace-mcp.cjs" "$URL/infra/mcp/bridge.cjs" 2>"$WORK/error" || status=$?
fi
case "$status" in
  0) ;;
  6) die "the name in $URL could not be found. Check that this computer is on the network TRACE is on. [dns]" ;;
  7|28) die "nothing answered at $URL. Check that TRACE is running and reachable from this computer. [network]" ;;
  35|51|58|60|77) die "the certificate presented at $URL is not trusted here. If TRACE uses its own certificate authority, the command TRACE shows includes it — copy the whole command again. [tls]" ;;
  22) die "$URL answered, but not with TRACE's bridge. The address may be missing its path (in a container install: …/trace-api), or this TRACE is older than 0.11. [routing]" ;;
  *) die "the download failed: $(cat "$WORK/error" 2>/dev/null)" ;;
esac

expected="$(tr -d '\r' < "$WORK/headers" | awk 'tolower($1) == "x-trace-bridge-sha256:" { print $2 }' | tail -1)"
actual="$(sha256 "$WORK/trace-mcp.cjs")"
[ -n "$expected" ] || die "the server did not say what it was serving; refusing to run it."
[ "$expected" = "$actual" ] || die "what was downloaded does not match the digest the server stated; refusing to run it."

# --- hand over to the bridge --------------------------------------------
set -- connect --url "$URL"
[ -z "$CACERT" ] || set -- "$@" --cacert "$CACERT"
[ -z "$CLIENT" ] || set -- "$@" --client "$CLIENT"
[ -z "$NAME" ] || set -- "$@" --name "$NAME"
[ -z "$DIR" ] || set -- "$@" --dir "$DIR"
# The setup code goes by environment, not on a command line other users of this computer could list.
TRACE_SETUP_CODE="$CODE" "$NODE" "$WORK/trace-mcp.cjs" "$@"
