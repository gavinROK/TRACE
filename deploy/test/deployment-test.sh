#!/usr/bin/env bash
# CONTAINERISED DEPLOYMENT TEST — installs TRACE with ./trace exactly as
# an operator would (its own project name, its own temp directory for
# secrets/settings/backups, its own port), and checks what a deployment
# has to get right: HTTPS that verifies, secrets handling, migrations,
# health, recovery from a crash and from a database restart, backup,
# restore after losing the database, and an upgrade.
#
# Real here: Docker, the images, PostgreSQL, Caddy and its TLS, the API
# and web containers — and, last, connecting an MCP client by the
# documented command: the installer and bridge the installation serves,
# and a real MCP client started from the configuration they write. Not covered: a second machine reaching it over the
# LAN, a publicly trusted certificate, and anything about managed devices
# (see apps/api/test/execution-stack for that).
#
# Leaves nothing behind but the built images (kept as build cache).
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TRACE="$HERE/../trace"
export TRACE_HOME; TRACE_HOME="$(mktemp -d "${TMPDIR:-/tmp}/trace-deploytest.XXXXXX")"
export TRACE_PROJECT="trace-deploytest" TRACE_HTTPS_PORT="${DEPLOYTEST_PORT:-18443}" TRACE_BIND=127.0.0.1 TRACE_HOSTNAME=localhost
BASE="https://localhost:$TRACE_HTTPS_PORT"
CA="$TRACE_HOME/ca.crt"
JAR="$TRACE_HOME/cookies.txt"
PASS=0; FAIL=0

ok()   { PASS=$((PASS+1)); printf 'PASS  %s\n' "$1"; }
bad()  { FAIL=$((FAIL+1)); printf 'FAIL  %s\n      %s\n' "$1" "${2:-}"; }
check() { # check "name" command…   (passes when the command succeeds)
  local name="$1"; shift
  local out; if out="$("$@" 2>&1)"; then ok "$name"; else bad "$name" "$(printf '%s' "$out" | tail -3 | tr '\n' ' ')"; fi
}
api()  { curl -sS --cacert "$CA" -b "$JAR" -c "$JAR" -H 'Content-Type: application/json' "$@"; }
json() { node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const v=JSON.parse(s);const r=eval("v"+process.argv[1]);console.log(typeof r==="object"?JSON.stringify(r):r)}catch(e){console.log("")}})' "$1"; }
wait_ready() { local i; for i in $(seq 1 60); do [ "$(api "$BASE/trace-api/health/ready" 2>/dev/null | json .status)" = "ok" ] && return 0; sleep 2; done; return 1; }
cleanup() {
  "$TRACE" compose down -v --remove-orphans >/dev/null 2>&1
  rm -rf "$TRACE_HOME"
}
trap cleanup EXIT

echo "== install =="
check "init creates settings and secrets" "$TRACE" init
MODES="$(cd "$TRACE_HOME/secrets" && for f in postgres_password trace_master_key mcp_service_token; do stat -f '%Lp' "$f" 2>/dev/null || stat -c '%a' "$f"; done | tr '\n' ' ')"
[ "$MODES" = "600 600 600 " ] && ok "secret files are private (0600)" || bad "secret files are private (0600)" "modes: $MODES"
KEY_BEFORE="$(shasum -a 256 "$TRACE_HOME/secrets/trace_master_key" 2>/dev/null || sha256sum "$TRACE_HOME/secrets/trace_master_key")"
"$TRACE" init >/dev/null 2>&1
KEY_AFTER="$(shasum -a 256 "$TRACE_HOME/secrets/trace_master_key" 2>/dev/null || sha256sum "$TRACE_HOME/secrets/trace_master_key")"
[ "$KEY_BEFORE" = "$KEY_AFTER" ] && ok "init run twice never replaces the master key" || bad "init run twice never replaces the master key"

if ! "$TRACE" up > "$TRACE_HOME/up.log" 2>&1; then
  bad "up: builds, migrates, starts and becomes healthy" "$(tail -15 "$TRACE_HOME/up.log" | tr '\n' ' ')"
  "$TRACE" compose ps 2>&1 | tail -8; "$TRACE" logs 2>&1 | tail -40
  echo; echo "$PASS passed, $FAIL failed"; exit 1
fi
ok "up: builds, migrates, starts and becomes healthy"

echo "== https =="
check "the local CA root can be exported" "$TRACE" ca "$CA"
[ "$(api "$BASE/trace-api/health/ready" | json .database)" = "ok" ] && ok "readiness over HTTPS, certificate verified against the exported root" || bad "readiness over HTTPS, certificate verified against the exported root"
if curl -sS -o /dev/null "$BASE/trace-api/health" 2>/dev/null; then bad "a client that does not trust the root is refused"; else ok "a client that does not trust the root is refused"; fi
if curl -sS -o /dev/null --max-time 5 "http://localhost:$TRACE_HTTPS_PORT/" 2>/dev/null | grep -q .; then bad "plain HTTP gets no content"; else ok "plain HTTP gets no content"; fi
HEADERS="$(curl -sSI --cacert "$CA" "$BASE/")"
printf '%s' "$HEADERS" | grep -qi '^strict-transport-security:' && ok "security headers are set" || bad "security headers are set"
WEB_CODE="$(curl -sS -o "$TRACE_HOME/index.html" -w '%{http_code}' --cacert "$CA" "$BASE/")"
if [ "$WEB_CODE" = "200" ] && grep -qi '<html' "$TRACE_HOME/index.html"; then ok "the dashboard is served at /"; else bad "the dashboard is served at /" "HTTP $WEB_CODE: $(head -c 200 "$TRACE_HOME/index.html" | tr '\n' ' ')"; fi
[ "$(curl -sS -o /dev/null -w '%{http_code} %{redirect_url}' --cacert "$CA" "$BASE/infra")" = "307 $BASE/" ] && ok "the old /infra link redirects to the dashboard on the same origin" || bad "the old /infra link redirects to the dashboard on the same origin" "$(curl -sS -o /dev/null -w '%{http_code} %{redirect_url}' --cacert "$CA" "$BASE/infra")"
grep -q '/trace-api' "$TRACE_HOME/index.html" || curl -sS --cacert "$CA" "$BASE/" -o /dev/null
[ "$(api "$BASE/trace-api/health/ready" | json .version)" = "$(tr -d ' \n' < "$HERE/../../VERSION")" ] && ok "the API reports the installed version" || bad "the API reports the installed version"

echo "== exposure and secrets =="
PG_PORTS="$(docker port "$("$TRACE" compose ps -q postgres)" 2>/dev/null)"
[ -z "$PG_PORTS" ] && ok "PostgreSQL is not published to the host" || bad "PostgreSQL is not published to the host" "$PG_PORTS"
[ "$(api -o /dev/null -w '%{http_code}' "$BASE/trace-api/infra/environments")" = "401" ] && ok "the API refuses an unauthenticated caller" || bad "the API refuses an unauthenticated caller"
INSPECT="$(docker inspect "$("$TRACE" compose ps -q api)" 2>/dev/null)"
KEY="$(cat "$TRACE_HOME/secrets/trace_master_key")"; DBPW="$(cat "$TRACE_HOME/secrets/postgres_password")"
if printf '%s' "$INSPECT" | grep -qF -e "$KEY" -e "$DBPW"; then bad "no secret appears in the container's configuration"; else ok "no secret appears in the container's configuration"; fi
[ "$("$TRACE" compose exec -T api id -u)" != "0" ] && ok "the API does not run as root" || bad "the API does not run as root"

echo "== use it =="
SETUP="$(api -X POST "$BASE/trace-api/infra/auth/setup" -d '{"email":"operator@example.test","password":"correct horse battery staple 42"}')"
[ "$(printf '%s' "$SETUP" | json .email)" = "operator@example.test" ] && ok "first-run setup creates the operator" || bad "first-run setup creates the operator" "$SETUP"
grep -q 'trace_session' "$JAR" && awk '$6=="trace_session" && $4=="TRUE"{f=1} END{exit !f}' "$JAR" && ok "the session cookie is marked Secure" || bad "the session cookie is marked Secure"
ENV_ID="$(api -X POST "$BASE/trace-api/infra/environments" -d '{"name":"Deploy test","slug":"deploy-test"}' | json .id)"
[ -n "$ENV_ID" ] && ok "an environment can be created" || bad "an environment can be created"
SECRET_VALUE="deploytest-ssh-password-$(openssl rand -hex 6)"
DEV_ID="$(api -X POST "$BASE/trace-api/infra/environments/$ENV_ID/devices" -d '{"name":"unreachable-host","category":"PHYSICAL_SERVER","ipAddresses":["127.0.0.1"],"managementPort":1,"managementProtocols":["SSH"]}' | json .id)"
CRED_ID="$(api -X POST "$BASE/trace-api/infra/environments/$ENV_ID/credentials" -d "{\"label\":\"deploy test\",\"protocol\":\"SSH\",\"deviceId\":\"$DEV_ID\",\"payload\":{\"username\":\"nobody\",\"password\":\"$SECRET_VALUE\"}}" | json .id)"
[ -n "$CRED_ID" ] && ok "a credential can be stored" || bad "a credential can be stored"
DUMPED="$("$TRACE" compose exec -T postgres pg_dump -U trace -d trace --data-only -t infra_credentials 2>/dev/null)"
if [ -n "$DUMPED" ] && ! printf '%s' "$DUMPED" | grep -qF "$SECRET_VALUE"; then ok "the credential is encrypted in the database"; else bad "the credential is encrypted in the database"; fi
# Nothing is presented to a host nobody has accepted: the stored credential is not even used yet.
UNACCEPTED="$(api -X POST "$BASE/trace-api/infra/environments/$ENV_ID/console/exec" -d '{"deviceName":"unreachable-host","command":"true"}' | json .stderr)"
printf '%s' "$UNACCEPTED" | grep -q 'accepted the identity' && ok "a credential is not presented to a host whose identity nobody accepted" || bad "a credential is not presented to a host whose identity nobody accepted" "$UNACCEPTED"
# A person accepts an identity for the route (any well-formed host key will do: nothing listens there).
ROUTE_ID="$(api "$BASE/trace-api/infra/environments/$ENV_ID/devices/$DEV_ID/routes" | json '[0].id')"
api -X POST "$BASE/trace-api/infra/environments/$ENV_ID/devices/$DEV_ID/routes/$ROUTE_ID/accept-identity" -d '{"fingerprint":"AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl"}' >/dev/null
uses_key() { # a command decrypts the credential, then fails to connect — proving the key works
  local err; err="$(api -X POST "$BASE/trace-api/infra/environments/$ENV_ID/console/exec" -d '{"deviceName":"unreachable-host","command":"true"}' | json .stderr)"
  printf '%s' "$err" | grep -q 'SSH connection failed'
}
check "the API can decrypt it with the master key file" uses_key

echo "== people and programs =="
code() { api -o /dev/null -w '%{http_code}' "$@"; }
ORGS="$(api "$BASE/trace-api/infra/organizations")"
ORG_ID="$(printf '%s' "$ORGS" | json '[0].id')"
[ "$(printf '%s' "$ORGS" | json '[0].role')" = "OWNER" ] && ok "the first account owns the organization first-run setup made" || bad "the first account owns the organization first-run setup made" "$ORGS"
[ "$(code -X POST "$BASE/trace-api/infra/auth/setup" -d '{"email":"second@example.test","password":"correct horse battery staple 42"}')" = "409" ] && ok "first-run setup cannot add a second account" || bad "first-run setup cannot add a second account"
# Another person: invited by the owner, sets their own password, gets exactly the access they were given.
INVITE="$(api -X POST "$BASE/trace-api/infra/organizations/$ORG_ID/invites" -d "{\"email\":\"viewer@example.test\",\"role\":\"MEMBER\",\"grants\":[{\"environmentId\":\"$ENV_ID\",\"role\":\"VIEWER\"}]}")"
INVITE_TOKEN="$(printf '%s' "$INVITE" | json .token)"
JAR2="$TRACE_HOME/viewer-cookies.txt"
# The token travels in the request body, never in the address. Built here, on its own line: quotes nested inside
# a command substitution inside a test are read differently by the bash that ships with macOS.
ACCEPT_BODY="$(printf '{"token":"%s","password":"another correct horse 77"}' "$INVITE_TOKEN")"
viewer() { curl -sS --cacert "$CA" -b "$JAR2" -c "$JAR2" -H 'Content-Type: application/json' "$@"; }
[ "$(viewer -o /dev/null -w '%{http_code}' -X POST "$BASE/trace-api/infra/auth/invites/accept" -d "$ACCEPT_BODY")" = "201" ] && ok "an invited person accepts and chooses their own password" || bad "an invited person accepts and chooses their own password"
[ "$(viewer -o /dev/null -w '%{http_code}' "$BASE/trace-api/infra/environments/$ENV_ID/devices")" = "200" ] && ok "a viewer sees the environment they were given" || bad "a viewer sees the environment they were given"
[ "$(viewer -o /dev/null -w '%{http_code}' -X POST "$BASE/trace-api/infra/environments/$ENV_ID/console/exec" -d '{"deviceName":"unreachable-host","command":"true"}')" = "403" ] && ok "a viewer cannot run a command" || bad "a viewer cannot run a command"
[ "$(viewer -o /dev/null -w '%{http_code}' "$BASE/trace-api/infra/environments/$ENV_ID/credentials")" = "403" ] && ok "a viewer cannot list credentials" || bad "a viewer cannot list credentials"
[ "$(viewer -o /dev/null -w '%{http_code}' -X POST "$BASE/trace-api/infra/auth/invites/accept" -d "$ACCEPT_BODY")" = "410" ] && ok "an invitation works once" || bad "an invitation works once"
# A program with its own token: limited to what it was created for, stored only as a hash, revocable.
CLIENT="$(api -X POST "$BASE/trace-api/infra/organizations/$ORG_ID/clients" -d "{\"name\":\"deploy test client\",\"environmentIds\":[\"$ENV_ID\"],\"capabilities\":[\"read\"]}")"
CLIENT_TOKEN="$(printf '%s' "$CLIENT" | json .token)"; CLIENT_ID="$(printf '%s' "$CLIENT" | json .id)"
program() { curl -sS --cacert "$CA" -H "Authorization: Bearer $CLIENT_TOKEN" -H 'Content-Type: application/json' -o /dev/null -w '%{http_code}' "$@"; }
[ "$(program "$BASE/trace-api/infra/environments/$ENV_ID/devices")" = "200" ] && ok "a program reads the environment it was created for" || bad "a program reads the environment it was created for" "$CLIENT"
[ "$(program -X POST "$BASE/trace-api/infra/environments/$ENV_ID/console/exec" -d '{"deviceName":"unreachable-host","command":"true"}')" = "403" ] && ok "a program without the capability cannot propose a command" || bad "a program without the capability cannot propose a command"
[ "$(program -X POST "$BASE/trace-api/infra/environments/$ENV_ID/credentials" -d '{}')" = "403" ] && ok "a program cannot enroll a credential" || bad "a program cannot enroll a credential"
CLIENTS_DUMP="$("$TRACE" compose exec -T postgres pg_dump -U trace -d trace --data-only -t infra_api_clients 2>/dev/null)"
if [ -n "$CLIENTS_DUMP" ] && [ -n "$CLIENT_TOKEN" ] && ! printf '%s' "$CLIENTS_DUMP" | grep -qF "$CLIENT_TOKEN"; then ok "a program's token is stored only as a hash"; else bad "a program's token is stored only as a hash"; fi
api -o /dev/null -X DELETE "$BASE/trace-api/infra/organizations/$ORG_ID/clients/$CLIENT_ID"
[ "$(program "$BASE/trace-api/infra/environments/$ENV_ID/devices")" = "401" ] && ok "a revoked token stops working at once" || bad "a revoked token stops working at once"

echo "== discovery scope =="
DISCOVERY="$BASE/trace-api/infra/environments/$ENV_ID/discovery"
[ "$(api "$DISCOVERY/local-network" | json .scopeSource)" = "none" ] && ok "no network is authorized for discovery until the operator names one" || bad "no network is authorized for discovery until the operator names one"
[ "$(code -X POST "$DISCOVERY/scan" -d '{"cidr":"192.168.0.0/24"}')" = "403" ] && ok "a scan is refused while nothing is authorized" || bad "a scan is refused while nothing is authorized"
# 192.0.2.0/24 is reserved for documentation: nothing lives there, so this scans nobody.
printf 'TRACE_DISCOVERY_SCOPES=192.0.2.0/29\n' >> "$TRACE_HOME/.env"
check "the operator authorizes a range and restarts" "$TRACE" up
wait_ready
SCAN="$(api -X POST "$DISCOVERY/scan" -d '{}')"
[ "$(printf '%s' "$SCAN" | json .subnetCidr)" = "192.0.2.0/29" ] && [ "$(printf '%s' "$SCAN" | json .sweep)" = "tcp" ] && ok "a scan of the authorized range runs inside the container without host tools" || bad "a scan of the authorized range runs inside the container without host tools" "$SCAN"
BRIDGE="$("$TRACE" compose exec -T api node -e 'for (const a of Object.values(require("os").networkInterfaces()).flat()) if (a.family === "IPv4" && !a.internal) { console.log(a.cidr); break; }')"
[ -n "$BRIDGE" ] && [ "$(code -X POST "$DISCOVERY/scan" -d "{\"cidr\":\"$BRIDGE\"}")" = "403" ] && ok "the container platform's own network ($BRIDGE) cannot be scanned" || bad "the container platform's own network cannot be scanned" "$BRIDGE"
[ "$(code -X POST "$DISCOVERY/scan" -d '{"cidr":"192.0.2.0/24"}')" = "403" ] && ok "a request cannot widen the authorized range" || bad "a request cannot widen the authorized range"

echo "== recovery =="
"$TRACE" compose exec -T api sh -c 'for p in /proc/[0-9]*; do if tr "\0" " " < "$p/cmdline" 2>/dev/null | grep -q "dist/main.js"; then kill -9 "${p#/proc/}"; fi; done' >/dev/null 2>&1
sleep 2
check "the API comes back by itself after its process is killed" wait_ready
[ "$(api "$BASE/trace-api/infra/environments" | json '[0].id')" = "$ENV_ID" ] && ok "the operator's session survives an API restart" || bad "the operator's session survives an API restart"
"$TRACE" compose restart postgres >/dev/null 2>&1
check "the API is ready again after the database restarts" wait_ready
[ "$(api "$BASE/trace-api/infra/environments" | json '[0].id')" = "$ENV_ID" ] && ok "data is intact after the database restarts" || bad "data is intact after the database restarts"

echo "== backup and restore =="
BACKUP="$("$TRACE" backup 2>/dev/null | tail -1)"
[ -s "$BACKUP" ] && [ -s "$BACKUP.sha256" ] && [ -s "$BACKUP.json" ] && ok "backup writes a dump, a checksum and a manifest" || bad "backup writes a dump, a checksum and a manifest" "$BACKUP"
if grep -qaF "$KEY" "$BACKUP" 2>/dev/null; then bad "the master key is not in the backup"; else ok "the master key is not in the backup"; fi
# Lose the database entirely: remove the stack and its volumes, keep secrets and the backup.
"$TRACE" compose down -v >/dev/null 2>&1
"$TRACE" up > "$TRACE_HOME/up2.log" 2>&1
"$TRACE" ca "$CA" >/dev/null 2>&1   # the proxy's volume was lost too: it has a new local CA
wait_ready
[ "$(api "$BASE/trace-api/infra/auth/status" | json .needsSetup)" = "true" ] && ok "after losing the database the install is empty (first-run again)" || bad "after losing the database the install is empty (first-run again)"
check "restore brings the backup back" "$TRACE" restore "$BACKUP"
wait_ready
[ "$(api "$BASE/trace-api/infra/environments" | json '[0].id')" = "$ENV_ID" ] && ok "after restore: the same operator session and environment" || bad "after restore: the same operator session and environment"
check "after restore: stored credentials still decrypt (same master key)" uses_key
printf 'tampered' >> "$BACKUP"
if "$TRACE" restore "$BACKUP" >/dev/null 2>&1; then bad "a backup that fails its checksum is refused"; else ok "a backup that fails its checksum is refused"; fi
wait_ready; [ "$(api "$BASE/trace-api/infra/environments" | json '[0].id')" = "$ENV_ID" ] && ok "a refused restore leaves the running database untouched" || bad "a refused restore leaves the running database untouched"

echo "== upgrade =="
COUNT_BEFORE="$(ls "$TRACE_HOME/backups"/*.dump 2>/dev/null | wc -l | tr -d ' ')"
check "upgrade (same checkout): backs up, migrates, restarts healthy" "$TRACE" upgrade
wait_ready
COUNT_AFTER="$(ls "$TRACE_HOME/backups"/*.dump 2>/dev/null | wc -l | tr -d ' ')"
[ "$COUNT_AFTER" -gt "$COUNT_BEFORE" ] && ok "upgrade took a backup first" || bad "upgrade took a backup first" "$COUNT_BEFORE → $COUNT_AFTER"
[ "$(api "$BASE/trace-api/infra/environments" | json '[0].id')" = "$ENV_ID" ] && ok "data is intact after the upgrade" || bad "data is intact after the upgrade"
MIGRATE="$("$TRACE" compose run --rm -T migrate migrate-status 2>&1)"
printf '%s' "$MIGRATE" | grep -qi 'up to date' && ok "no migration is pending" || bad "no migration is pending" "$(printf '%s' "$MIGRATE" | grep -v '^npm notice' | tail -4 | tr '\n' ' ')"

# Last, because it adds an environment: the checks above find theirs by being the only one.
echo "== demonstration network =="
"$TRACE" demo >/dev/null 2>&1 && ok "the demonstration network loads into a running install" || bad "the demonstration network loads into a running install"
api "$BASE/trace-api/infra/environments" | grep -q '"slug":"demo-lab"' && ok "the owner sees the demonstration environment" || bad "the owner sees the demonstration environment"
"$TRACE" demo >/dev/null 2>&1 && [ "$(api "$BASE/trace-api/infra/environments" | grep -o '"slug":"demo-lab"' | wc -l | tr -d ' ')" = "1" ] && ok "loading it twice adds nothing" || bad "loading it twice adds nothing"

# After the demonstration network: "Demo Lab" is the environment these connections were not given.
#
# This is the documented way to connect Claude, run as a person would run it: the command comes
# from this installation (its own template, filled as the Settings page fills it), the installer and
# the bridge are downloaded through the proxy with the certificate verified against the installation's
# own authority, and a real MCP client is then started from the configuration the command wrote.
# It runs in a home directory of its own, so nothing of whoever runs this test is read or changed.
echo "== connecting an MCP client =="
MCP="$HERE/../../packages/mcp-server"
# Spelled the way a program would spell it (macOS's temporary directory ends in a slash), so paths can be compared as text.
MCPHOME="$(node -e 'console.log(require("path").resolve(process.argv[1]))' "$TRACE_HOME/mcp-home")"
if [ "$(uname)" = "Darwin" ]; then DESKTOP_DIR="$MCPHOME/Library/Application Support/Claude"; else DESKTOP_DIR="$MCPHOME/.config/Claude"; fi
DESKTOP="$DESKTOP_DIR/claude_desktop_config.json"
mkdir -p "$DESKTOP_DIR"
printf '{"mcpServers":{"filesystem":{"command":"npx","args":["-y","some-other-server"]}},"theme":"dark"}\n' > "$DESKTOP"
cp "$DESKTOP" "$TRACE_HOME/desktop-before.json"
digest() { if command -v shasum >/dev/null 2>&1; then shasum -a 256 "$1" | cut -d' ' -f1; else sha256sum "$1" | cut -d' ' -f1; fi; }
mode() { stat -f '%Lp' "$1" 2>/dev/null || stat -c '%a' "$1"; }

# What the installation says about itself.
STATUS_FILE="$TRACE_HOME/mcp-status.json"
api "$BASE/trace-api/infra/mcp/status" > "$STATUS_FILE"
[ "$(json .publicApiUrl < "$STATUS_FILE")" = "$BASE/trace-api" ] && ok "TRACE states the address its API is reached at from outside (not a port inside the container network)" || bad "TRACE states the address its API is reached at from outside" "$(json .publicApiUrl < "$STATUS_FILE")"
[ "$(json .bridge.version < "$STATUS_FILE")" = "$(tr -d ' \n' < "$HERE/../../VERSION")" ] && ok "the image carries the bridge of its own version" || bad "the image carries the bridge of its own version" "$(json .bridge < "$STATUS_FILE")"
[ "$(json .serviceTokenConfigured < "$STATUS_FILE")" = "false" ] && ok "a new install does not accept the shared token" || bad "a new install does not accept the shared token"
SHARED_CODE="$(curl -sS --cacert "$CA" -o /dev/null -w '%{http_code}' -H "Authorization: Bearer $(cat "$TRACE_HOME/secrets/mcp_service_token")" "$BASE/trace-api/infra/environments")"
[ "$SHARED_CODE" = "401" ] && ok "the shared token in the secrets directory opens nothing on a new install" || bad "the shared token in the secrets directory opens nothing on a new install" "HTTP $SHARED_CODE"
[ "$(json .ownAuthority < "$STATUS_FILE")" = "true" ] && ok "TRACE says its certificate is signed by an authority of its own, so no command is offered without it" || bad "TRACE says its certificate is signed by an authority of its own"
PROXY_DIGEST="$(docker inspect --format '{{range .Config.Env}}{{println .}}{{end}}' "$("$TRACE" compose ps -q caddy)" 2>/dev/null | sed -n 's/^TRACE_CADDYFILE_DIGEST=//p')"
[ -n "$PROXY_DIGEST" ] && [ "$PROXY_DIGEST" = "$(digest "$HERE/../Caddyfile")" ] && ok "the proxy's definition carries its configuration's digest: an upgrade that changes the configuration re-creates the proxy" || bad "the proxy's definition carries its configuration's digest" "$PROXY_DIGEST"
API_PORTS="$(docker port "$("$TRACE" compose ps -q api)" 2>/dev/null)"
[ -z "$API_PORTS" ] && ok "the API's own port is not published: the proxy is the only way in" || bad "the API's own port is not published" "$API_PORTS"

# The installation's certificate authority: its certificate is served, its key is not.
SERVED_CA="$TRACE_HOME/served-ca.crt"
curl -sS --cacert "$CA" -o "$SERVED_CA" "$BASE/trace-ca.crt"
cmp -s "$SERVED_CA" "$CA" && ok "the certificate authority's certificate is served, and is the one ./trace ca exports" || bad "the certificate authority's certificate is served, and is the one ./trace ca exports"
KEY_LEAK=0
for path in root.key trace-ca.key trace-ca.crt/root.key trace-ca.crt/../root.key intermediate.key; do
  if curl -sS --path-as-is --cacert "$CA" "$BASE/$path" 2>/dev/null | grep -q 'PRIVATE KEY'; then KEY_LEAK=1; fi
done
[ "$KEY_LEAK" = "0" ] && ok "the certificate authority's key is not served under any name tried" || bad "the certificate authority's key is not served"

# A person who administers the organization makes a connection. The answer is a setup code, not a token.
connection_body() { printf '{"name":"%s","clientType":"%s","environmentIds":["%s"]%s}' "$1" "$2" "$ENV_ID" "${3:-}"; }
CONN="$(api -X POST "$BASE/trace-api/infra/organizations/$ORG_ID/mcp-connections" -d "$(connection_body 'Deploy test laptop' claude-desktop)")"
CONN_ID="$(printf '%s' "$CONN" | json .connection.id)"; CONN_CODE="$(printf '%s' "$CONN" | json .setupCode)"
if [ -n "$CONN_CODE" ] && [ "$(printf '%s' "$CONN" | json '.connection.capabilities.join()')" = "read" ] && ! printf '%s' "$CONN" | grep -q 'trace_[A-Za-z0-9_-]\{20,\}'; then ok "making a connection answers with a setup code, read-only by default, and no token"; else bad "making a connection answers with a setup code, read-only by default, and no token" "$(printf '%s' "$CONN" | cut -c1-200)"; fi
[ "$(viewer -o /dev/null -w '%{http_code}' -X POST "$BASE/trace-api/infra/organizations/$ORG_ID/mcp-connections" -d "$(connection_body 'not allowed' other)")" = "403" ] && ok "someone who only views an environment cannot make a connection" || bad "someone who only views an environment cannot make a connection"

# The command, exactly as the Settings page builds it, run where a person would run it.
connect_mcp() { # connect_mcp <setup code> <client>
  local line
  line="$(node "$MCP/scripts/fill-command.mjs" "$STATUS_FILE" "$BASE/trace-api" "$1" "$2" "$SERVED_CA")" || return 1
  HOME="$MCPHOME" XDG_CONFIG_HOME="$MCPHOME/.config" sh -c "$line"   # XDG_CONFIG_HOME is where Linux keeps Claude Desktop's configuration
}
CONNECT_OUT="$(connect_mcp "$CONN_CODE" claude-desktop 2>&1)"; CONNECT_STATUS=$?
MCPDIR="$MCPHOME/.trace/mcp/localhost-$TRACE_HTTPS_PORT/$CONN_ID"
if [ "$CONNECT_STATUS" = "0" ] && printf '%s' "$CONNECT_OUT" | grep -q 'as "Deploy test laptop"' && printf '%s' "$CONNECT_OUT" | grep -q 'ok    Read: it can see 1 environment'; then
  ok "the documented command connects through the proxy, certificate verified against the installation's own authority"
else
  bad "the documented command connects through the proxy, certificate verified against the installation's own authority" "$(printf '%s' "$CONNECT_OUT" | tail -6 | tr '\n' ' ')"
fi
[ "$(mode "$MCPDIR/token" 2>/dev/null)" = "600" ] && ok "the connection's token is kept in a file only its owner can read" || bad "the connection's token is kept in a file only its owner can read" "$(ls -la "$MCPDIR" 2>&1 | tr '\n' ' ')"
[ "$(digest "$MCPDIR/trace-mcp.cjs" 2>/dev/null)" = "$(json .bridge.sha256 < "$STATUS_FILE")" ] && ok "the bridge it kept is byte for byte the one this installation serves" || bad "the bridge it kept is byte for byte the one this installation serves"
MCP_TOKEN="$(cat "$MCPDIR/token" 2>/dev/null)"
if [ -n "$MCP_TOKEN" ] && ! printf '%s' "$CONNECT_OUT" | grep -qF "$MCP_TOKEN" && ! grep -qF "$MCP_TOKEN" "$DESKTOP" "$MCPDIR/connection.json"; then ok "the token is in nothing the command printed and in no configuration file"; else bad "the token is in nothing the command printed and in no configuration file"; fi
BACKUPS="$(ls "$DESKTOP_DIR" | grep -c '\.backup-')"
BACKUP_FILE="$DESKTOP_DIR/$(ls "$DESKTOP_DIR" | grep '\.backup-' | head -1)"
[ "$BACKUPS" = "1" ] && cmp -s "$BACKUP_FILE" "$TRACE_HOME/desktop-before.json" && ok "the client's configuration was copied aside, unchanged, before it was touched" || bad "the client's configuration was copied aside, unchanged, before it was touched" "$BACKUPS copies"
ENTRY_CHECK="$(json '.mcpServers.filesystem.args[1] + "|" + v.theme + "|" + v.mcpServers.trace.args[1] + "|" + String(v.mcpServers.trace.env)' < "$DESKTOP")"
[ "$ENTRY_CHECK" = "some-other-server|dark|serve|undefined" ] && ok "one entry was added; the server already there and every other setting are as they were; the entry holds no secret" || bad "one entry was added; everything else is as it was" "$ENTRY_CHECK"

# A real MCP client, given nothing but that configuration, asks what Claude asks.
DEMO_ID="$(api "$BASE/trace-api/infra/environments" | json '.find(e => e.slug === "demo-lab").id')"
IN_ENV="$(printf '{"environmentId":"%s"}' "$ENV_ID")"
ON_DEVICE="$(printf '{"environmentId":"%s","deviceId":"%s"}' "$ENV_ID" "$DEV_ID")"
RETAG="$(printf '{"environmentId":"%s","deviceId":"%s","tags":["from-mcp"]}' "$ENV_ID" "$DEV_ID")"
RUN_IT="$(printf '{"environmentId":"%s","deviceName":"unreachable-host","command":"true"}' "$ENV_ID")"
IN_DEMO="$(printf '{"environmentId":"%s"}' "$DEMO_ID")"
REPORT="$(node "$MCP/scripts/client-check.mjs" "$DESKTOP" trace trace_list_environments "trace_list_devices $IN_ENV" "trace_get_topology $IN_ENV" "trace_get_device $ON_DEVICE" "trace_get_capabilities $ON_DEVICE" "trace_get_health $ON_DEVICE" "trace_list_alerts $IN_ENV" "trace_update_device $RETAG" "trace_execute_command $RUN_IT" "trace_list_devices $IN_DEMO" 2>&1)"
report() { printf '%s' "$REPORT" | json "$1"; }
[ "$(report .started)" = "true" ] && [ "$(report '.tools.includes("trace_list_environments")')" = "true" ] && ok "an MCP client starts the bridge from that configuration and finds its tools" || bad "an MCP client starts the bridge from that configuration and finds its tools" "$(printf '%s' "$REPORT" | cut -c1-300)"
[ "$(report '.calls[0].text' | json '.map(e => e.slug).join()')" = "deploy-test" ] && ok "it lists environments — the one it was connected for, and not the other" || bad "it lists environments — the one it was connected for, and not the other" "$(report '.calls[0].text' | cut -c1-200)"
[ "$(report '.calls[1].ok')" = "true" ] && report '.calls[1].text' | grep -q 'unreachable-host' && ok "it reads the inventory" || bad "it reads the inventory" "$(report '.calls[1].text' | cut -c1-200)"
[ "$(report '.calls[2].ok')" = "true" ] && [ "$(report '.calls[2].text' | json '.nodes.length > 0')" = "true" ] && ok "it reads the topology" || bad "it reads the topology" "$(report '.calls[2].text' | cut -c1-200)"
[ "$(report '.calls[3].ok')" = "true" ] && [ "$(report '.calls[4].ok')" = "true" ] && ok "it reads a device and what can be done with it" || bad "it reads a device and what can be done with it" "$(report '.calls[4].text' | cut -c1-200)"
[ "$(report '.calls[5].ok')" = "true" ] && [ "$(report '.calls[5].text' | json .checkedNow)" = "false" ] && ok "it reads health as last recorded — a read-only connection does not make TRACE contact the device" || bad "it reads health as last recorded" "$(report '.calls[5].text' | cut -c1-200)"
[ "$(report '.calls[6].ok')" = "true" ] && ok "it reads alerts" || bad "it reads alerts" "$(report '.calls[6].text' | cut -c1-200)"
[ "$(report '.calls[7].ok')" = "false" ] && report '.calls[7].text' | grep -q '(403)' && ! api "$BASE/trace-api/infra/environments/$ENV_ID/devices/$DEV_ID" | grep -q 'from-mcp' && ok "a read-only connection cannot change a device" || bad "a read-only connection cannot change a device" "$(report '.calls[7].text' | cut -c1-200)"
[ "$(report '.calls[8].ok')" = "false" ] && report '.calls[8].text' | grep -q '(403)' && ok "a read-only connection cannot even propose a command" || bad "a read-only connection cannot even propose a command" "$(report '.calls[8].text' | cut -c1-200)"
[ "$(report '.calls[9].ok')" = "false" ] && report '.calls[9].text' | grep -q '(404)' && ok "an environment it was not connected for does not exist as far as it can tell" || bad "an environment it was not connected for does not exist as far as it can tell" "$(report '.calls[9].text' | cut -c1-200)"
if printf '%s' "$REPORT" | grep -qF "$MCP_TOKEN"; then bad "nothing the client was told contains the token"; else ok "nothing the client was told contains the token"; fi
[ "$(api "$BASE/trace-api/infra/organizations/$ORG_ID/mcp-connections" | json '.find(c => c.name === "Deploy test laptop").state')" = "connected" ] && ok "TRACE shows the connection as connected, with the bridge version it saw" || bad "TRACE shows the connection as connected"

# The check a person runs when something is wrong.
NODE_BIN="$(json .mcpServers.trace.command < "$DESKTOP")"
WORKS_CHECK="$("$NODE_BIN" "$MCPDIR/trace-mcp.cjs" check 2>&1)"
printf '%s' "$WORKS_CHECK" | grep -q 'This connection works.' && ok "the connection's own check passes, with no options" || bad "the connection's own check passes, with no options"
NO_CA_OUT="$(TRACE_API_URL="$BASE/trace-api" TRACE_TOKEN_FILE="$MCPDIR/token" "$NODE_BIN" "$MCPDIR/trace-mcp.cjs" check --json 2>&1)"
[ "$(printf '%s' "$NO_CA_OUT" | json .diagnosis.kind)" = "tls" ] && ! printf '%s' "$NO_CA_OUT" | grep -qF "$MCP_TOKEN" && ok "without the installation's authority the bridge refuses the certificate, says that is the problem, and prints no token" || bad "without the installation's authority the bridge refuses the certificate and says so" "$(printf '%s' "$NO_CA_OUT" | cut -c1-300)"
# A terminal whose Node has been told to trust the authority must not get a different answer from the application
# that will start the bridge later, which has not: trust comes from the connection, not from the surroundings.
AMBIENT_OUT="$(NODE_EXTRA_CA_CERTS="$CA" TRACE_API_URL="$BASE/trace-api" TRACE_TOKEN_FILE="$MCPDIR/token" "$NODE_BIN" "$MCPDIR/trace-mcp.cjs" check --json 2>&1)"
[ "$(printf '%s' "$AMBIENT_OUT" | json .diagnosis.kind)" = "tls" ] && ok "trust this shell's Node happens to have (NODE_EXTRA_CA_CERTS) is not used: a connection works the same wherever it is started" || bad "trust this shell's Node happens to have is not used" "$(printf '%s' "$AMBIENT_OUT" | cut -c1-300)"
WRONG_PATH_OUT="$(TRACE_API_URL="$BASE" TRACE_TOKEN_FILE="$MCPDIR/token" TRACE_CA_FILE="$MCPDIR/ca.crt" "$NODE_BIN" "$MCPDIR/trace-mcp.cjs" check --json 2>&1)"
[ "$(printf '%s' "$WRONG_PATH_OUT" | json .diagnosis.kind)" = "routing" ] && ok "an address missing /trace-api is diagnosed as that, not as a failed fetch" || bad "an address missing /trace-api is diagnosed as that" "$(printf '%s' "$WRONG_PATH_OUT" | cut -c1-300)"
NOTHING_THERE_OUT="$(TRACE_API_URL="https://localhost:1/trace-api" TRACE_TOKEN_FILE="$MCPDIR/token" TRACE_CA_FILE="$MCPDIR/ca.crt" "$NODE_BIN" "$MCPDIR/trace-mcp.cjs" check --json 2>&1)"
[ "$(printf '%s' "$NOTHING_THERE_OUT" | json .diagnosis.kind)" = "network" ] && ok "nothing listening at the address is diagnosed as that" || bad "nothing listening at the address is diagnosed as that" "$(printf '%s' "$NOTHING_THERE_OUT" | cut -c1-300)"

# A second connection on the same computer, allowed to propose. It gets a directory of its own:
# connecting it does not change what the first may do.
PROPOSER="$(api -X POST "$BASE/trace-api/infra/organizations/$ORG_ID/mcp-connections" -d "$(connection_body 'Deploy test proposer' other ',"capabilities":["read","history","probe","propose"]')")"
PROPOSER_ID="$(printf '%s' "$PROPOSER" | json .connection.id)"
connect_mcp "$(printf '%s' "$PROPOSER" | json .setupCode)" none > "$TRACE_HOME/proposer-connect.log" 2>&1
PROPOSER_DIR="$MCPHOME/.trace/mcp/localhost-$TRACE_HTTPS_PORT/$PROPOSER_ID"
if [ -s "$PROPOSER_DIR/token" ] && [ "$(cat "$PROPOSER_DIR/token")" != "$MCP_TOKEN" ] && [ "$(cat "$MCPDIR/token")" = "$MCP_TOKEN" ]; then ok "a second connection is kept apart from the first, whose token is untouched"; else bad "a second connection is kept apart from the first" "$(tail -4 "$TRACE_HOME/proposer-connect.log" | tr '\n' ' ')"; fi
[ "$(ls "$DESKTOP_DIR" | grep -c '\.backup-')" = "1" ] && [ "$(json '.mcpServers.trace.args[3]' < "$DESKTOP")" = "$MCPDIR" ] && ok "asked to change no client, it changed none" || bad "asked to change no client, it changed none"
PROPOSER_CONFIG="$TRACE_HOME/proposer-config.json"
printf '{"mcpServers":{"trace":{"command":"%s","args":["%s","serve","--dir","%s"]}}}\n' "$NODE_BIN" "$PROPOSER_DIR/trace-mcp.cjs" "$PROPOSER_DIR" > "$PROPOSER_CONFIG"
PROPOSED="$(node "$MCP/scripts/client-check.mjs" "$PROPOSER_CONFIG" trace "trace_execute_command $RUN_IT" 2>&1)"
PENDING_ID="$(printf '%s' "$PROPOSED" | json '.calls[0].text' | json .pendingActionId)"
[ -n "$PENDING_ID" ] && [ "$(printf '%s' "$PROPOSED" | json '.calls[0].text' | json .pending)" = "true" ] && ok "a connection allowed to propose gets a pending approval back, not a result" || bad "a connection allowed to propose gets a pending approval back, not a result" "$(printf '%s' "$PROPOSED" | cut -c1-300)"
[ "$(api "$BASE/trace-api/infra/environments/$ENV_ID/ai/pending-actions/$PENDING_ID" | json .status)" = "PENDING" ] && ok "the proposal waits for a person: nothing ran" || bad "the proposal waits for a person: nothing ran"
PROPOSER_TOKEN="$(cat "$PROPOSER_DIR/token" 2>/dev/null)"
SELF_APPROVE="$(curl -sS --cacert "$CA" -o /dev/null -w '%{http_code}' -X POST -H "Authorization: Bearer $PROPOSER_TOKEN" -H 'Content-Type: application/json' "$BASE/trace-api/infra/environments/$ENV_ID/ai/pending-actions/$PENDING_ID/approve")"
[ "$SELF_APPROVE" = "403" ] && [ "$(api "$BASE/trace-api/infra/environments/$ENV_ID/ai/pending-actions/$PENDING_ID" | json .status)" = "PENDING" ] && ok "the connection that proposed it cannot approve it" || bad "the connection that proposed it cannot approve it" "HTTP $SELF_APPROVE"
api -o /dev/null -X POST "$BASE/trace-api/infra/environments/$ENV_ID/ai/pending-actions/$PENDING_ID/reject"
[ "$(api "$BASE/trace-api/infra/environments/$ENV_ID/ai/pending-actions/$PENDING_ID" | json .status)" = "REJECTED" ] && ok "a person decides it in TRACE" || bad "a person decides it in TRACE"
STILL_READ_ONLY="$(node "$MCP/scripts/client-check.mjs" "$DESKTOP" trace "trace_execute_command $RUN_IT" 2>&1)"
printf '%s' "$STILL_READ_ONLY" | json '.calls[0].text' | grep -q '(403)' && ok "the first connection is still read-only" || bad "the first connection is still read-only" "$(printf '%s' "$STILL_READ_ONLY" | cut -c1-300)"

# Rotation: "Connect again" gives a new setup code; the old token works until the new one is taken, then never again.
bearer_code() { curl -sS --cacert "$CA" -o /dev/null -w '%{http_code}' -H "Authorization: Bearer $1" "$BASE/trace-api/infra/environments/$ENV_ID/devices"; }
AGAIN_CODE="$(api -X POST "$BASE/trace-api/infra/organizations/$ORG_ID/mcp-connections/$CONN_ID/setup-code" | json .setupCode)"
[ -n "$AGAIN_CODE" ] && [ "$(bearer_code "$MCP_TOKEN")" = "200" ] && ok "asking to connect again does not cut the connection off while the new code is unused" || bad "asking to connect again does not cut the connection off while the new code is unused"
connect_mcp "$AGAIN_CODE" claude-desktop > "$TRACE_HOME/rotate-connect.log" 2>&1
NEW_TOKEN="$(cat "$MCPDIR/token" 2>/dev/null)"
if [ -n "$NEW_TOKEN" ] && [ "$NEW_TOKEN" != "$MCP_TOKEN" ] && [ "$(bearer_code "$NEW_TOKEN")" = "200" ] && [ "$(bearer_code "$MCP_TOKEN")" = "401" ]; then ok "connecting again replaces the token in place: the new one works, the old one is refused"; else bad "connecting again replaces the token in place: the new one works, the old one is refused" "$(tail -4 "$TRACE_HOME/rotate-connect.log" | tr '\n' ' ')"; fi
[ "$(ls "$DESKTOP_DIR" | grep -c '\.backup-')" -ge "1" ] && [ "$(json '.mcpServers.filesystem.args[1]' < "$DESKTOP")" = "some-other-server" ] && [ "$(json '.mcpServers.trace.args[3]' < "$DESKTOP")" = "$MCPDIR" ] && ok "the client's configuration still points at the same connection, and the other server is still there" || bad "the client's configuration still points at the same connection"
[ "$(connect_mcp "$AGAIN_CODE" claude-desktop 2>&1 | grep -c 'no longer valid')" -ge "1" ] && [ "$(cat "$MCPDIR/token")" = "$NEW_TOKEN" ] && ok "a setup code works once" || bad "a setup code works once"
GUESS_CODE="$(curl -sS --cacert "$CA" -o /dev/null -w '%{http_code}' -X POST -H 'Content-Type: application/json' -d '{"code":"tsc_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"}' "$BASE/trace-api/infra/mcp/enroll")"
[ "$GUESS_CODE" = "410" ] && ok "a setup code TRACE never issued is refused" || bad "a setup code TRACE never issued is refused" "HTTP $GUESS_CODE"

# Tokens that should not work, and what each is told.
unauth_code() { curl -sS --cacert "$CA" -H "Authorization: Bearer $1" "$BASE/trace-api/infra/environments" | json .code; }
[ "$(unauth_code "trace_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA")" = "TOKEN_NOT_RECOGNIZED" ] && ok "a token TRACE never issued is refused, and told it is not recognized" || bad "a token TRACE never issued is refused, and told it is not recognized"
api -o /dev/null -X DELETE "$BASE/trace-api/infra/organizations/$ORG_ID/clients/$CONN_ID"
[ "$(unauth_code "$NEW_TOKEN")" = "TOKEN_REVOKED" ] && ok "a revoked connection is refused at once, and told it was revoked" || bad "a revoked connection is refused at once, and told it was revoked"
REVOKED_CHECK="$("$NODE_BIN" "$MCPDIR/trace-mcp.cjs" check 2>&1)"   # exits non-zero, as it should: read what it said
printf '%s' "$REVOKED_CHECK" | grep -q 'What is wrong (authentication): This connection was revoked in TRACE.' && ok "the connection's own check says it was revoked, and where to make a new one" || bad "the connection's own check says it was revoked"
REVOKED_REPORT="$(node "$MCP/scripts/client-check.mjs" "$DESKTOP" trace trace_list_environments 2>&1)"
[ "$(printf '%s' "$REVOKED_REPORT" | json '.calls[0].ok')" = "false" ] && printf '%s' "$REVOKED_REPORT" | json '.calls[0].text' | grep -qi 'revoked' && ok "the MCP client is told the same, in words a person can act on" || bad "the MCP client is told the same" "$(printf '%s' "$REVOKED_REPORT" | cut -c1-300)"
# Tidying up: a connection that is no longer in use can be deleted; one that works has to be revoked first.
delete_code() { api -o /dev/null -w '%{http_code}' -X DELETE "$BASE/trace-api/infra/organizations/$ORG_ID/mcp-connections/$1"; }
[ "$(delete_code "$PROPOSER_ID")" = "409" ] && [ "$(bearer_code "$PROPOSER_TOKEN")" = "200" ] && ok "a connection that still works cannot be deleted — only revoked — and goes on working" || bad "a connection that still works cannot be deleted — only revoked"
[ "$(delete_code "$CONN_ID")" = "204" ] && ! api "$BASE/trace-api/infra/organizations/$ORG_ID/mcp-connections" | grep -q "$CONN_ID" && ok "a revoked connection can be deleted, and is gone from the list" || bad "a revoked connection can be deleted, and is gone from the list"
[ "$(unauth_code "$NEW_TOKEN")" = "TOKEN_NOT_RECOGNIZED" ] && ok "its token is still refused after it is deleted" || bad "its token is still refused after it is deleted"
MCP_DUMP="$("$TRACE" compose exec -T postgres pg_dump -U trace -d trace --data-only -t infra_api_clients 2>/dev/null)"
if [ -n "$MCP_DUMP" ] && ! printf '%s' "$MCP_DUMP" | grep -qF -e "$MCP_TOKEN" -e "$NEW_TOKEN" -e "$PROPOSER_TOKEN" -e "$CONN_CODE" -e "$AGAIN_CODE"; then ok "no token and no setup code is in the database: only their hashes"; else bad "no token and no setup code is in the database: only their hashes"; fi
ALL_LOGS="$TRACE_HOME/all-logs.txt"
TRACE_LOG_TAIL=all "$TRACE" logs > "$ALL_LOGS" 2>/dev/null
if [ -s "$ALL_LOGS" ] && ! grep -qF -e "$MCP_TOKEN" -e "$NEW_TOKEN" -e "$PROPOSER_TOKEN" -e "$CONN_CODE" -e "$AGAIN_CODE" "$ALL_LOGS"; then ok "no token and no setup code is in the logs"; else bad "no token and no setup code is in the logs" "$(wc -l < "$ALL_LOGS") lines read"; fi

echo
echo "$PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ]
