# venya integration (`InfraManagementProtocol.VENYA_AGENT`)

An optional, agent-based way for TRACE to reach machines. A **venya
executor** is an agent on a machine you control; it runs each command in
an ephemeral sandbox and injects secrets TRACE never sees. TRACE treats
venya as one more transport behind the existing connector interface.

| TRACE keeps | venya keeps |
| --- | --- |
| operator login, inventory, topology, approvals, audit log, UI, MCP | executor enrollment, mTLS, certificates, the sandbox, secret storage and injection, output redaction |

TRACE speaks **only venya's client-facing HTTP API** (`/api/v1`, the layer
`venya-cli` and `venya-mcp` use). It never touches venya's internal
server↔executor relay, and no venya source is vendored here.

## Using it

1. On the machine TRACE runs on: `venya login` (touch your security key).
2. TRACE → **Settings → venya → Connect**. TRACE's server reads the session
   the CLI just saved and stores it encrypted. Nothing is pasted and the
   token never passes through the browser. (If venya's CLI isn't on this
   machine, the same panel accepts a server URL + token instead.)
3. Every active executor appears as a device (`VENYA_AGENT`, tag `venya`).
   Ones that answer a live health check are marked `ENROLLED`, which is
   what puts them under scheduled polling.
4. Use them like any device: **Test connection**, the `os_info` diagnostic,
   and the **Console**.

A venya session is authorized by a person with a hardware key. TRACE
keeps it working until venya's hard cap — four hours by default — and
then it is over: Settings shows **Session expired**, venya devices read
`UNKNOWN`, and step 1–2 again is the only fix. TRACE cannot extend it and
does not try.

(How venya actually behaves, observed against its real server: every
request extends a 15-minute idle window; once a session has sat idle
past it, the next request is refused and the client renews — and renewal
issues a new token and kills the old one. With TRACE polling every few
minutes a renewal is rare, but it must be handled exactly right when it
happens, which is what the session registry is for.)

### Console commands on a venya device

venya has no shell. A command is **one binary, by absolute path, plus
arguments** — pipes, redirects, `;` and `&&` are rejected by venya:

    /usr/bin/uname -a

To have venya inject stored secrets as files for that one run, name them
first (venya CLI style), then `--`:

    --secret web3-ssh -- /usr/bin/sshpass -f /run/secrets/venya/<secret id> /usr/bin/ssh admin@10.0.0.5 uptime

venya removes exact copies of a secret from the output. It cannot catch a
command that prints the secret in another form (`base64`, `cut`, …), so
TRACE does not treat that redaction as containment
(`docs/adr/0003-secret-bearing-execution.md`):

- **Only a person can write a `--secret` command**, in the console. An
  AI or MCP client that proposes one is refused — approval does not
  unlock it.
- **Its output is not kept.** It is returned once to the person who ran
  it; the history records the run, its exit status and which secret
  keys it named, with no output.

Until access routes exist, this means an agent cannot reach a host
*behind* an executor; a person can.

The command runs **inside the executor's sandbox**, so `uptime`, disk and
load describe the sandbox, not the host — which is why this connector
offers no metrics. Use IP addresses for targets; the sandbox does not
resolve local hostnames. Secret names and ids are listed under Settings →
venya (names only — venya never returns a value to anyone).

## HTTP routes

All under `/infra/environments/:environmentId/venya`, behind
`TraceAccessGuard`.

| Route | Who | Does |
| --- | --- | --- |
| `GET /status` | human, MCP | `not_connected` / `active` / `expired` / `unreachable`, plus venya's executors and the device mirroring each. Never errors for a venya-side problem. |
| `GET /secrets` | human, MCP | Secret metadata: id, key, purpose/username/executor hints. |
| `POST /connect` | **human only** | `{useLocalCliSession: true}` or `{serverUrl, accessToken}`, optional `caCertPath`. Proves the session works, stores it, then syncs. Also how an expired session is renewed. |
| `POST /sync` | **human only** | Re-mirrors venya's executors into inventory. |
| `DELETE /session` | **human only** | Forgets the stored session. Devices stay; they read `UNKNOWN`. |

An expired venya session is reported as **409** with
`code: "VENYA_SESSION_EXPIRED"` — never 401, which TRACE's own clients
read as "your TRACE login is invalid". An unreachable or erroring core is
502 (`VENYA_UNAVAILABLE`); a bad URL, CA path, or missing CLI session is
400. This translation is done once, app-wide, by `VenyaExceptionFilter`,
so the console, diagnostics and health routes report a venya failure the
same way the venya routes do.

## Files

`connectors/venya/` — the transport

- `venya-client.ts` — the HTTP client. Single-flight session renewal; one
  deadline per request covering every step; a shared, short-lived executor
  list so a poll of N venya devices is one request; token scrubbing on
  every error message; `NodeVenyaHttpClient` (total deadline, cancellation,
  response-size cap, no redirect following); `assertSafeServerUrl` (https,
  or http on loopback only; no credentials, query string or fragment).
- `venya-session.registry.ts` — one live client per venya session. **A
  stored session is identified by its credential row**, not by whichever
  token a caller holds. After a renewal the row is rewritten with the
  client's *current* token, by row id, with retries — so one failed write
  is repaired by the next, never stranding the row. A token in the row
  that this process never held means another TRACE process renewed the
  session: the client follows it, and the row is re-read before a session
  is ever declared expired.
- `venya-connector.ts` — `implements InfraConnector`: `getHealth`
  (`ONLINE` only for an executor venya calls active and that is
  heartbeating; `UNKNOWN`, never `OFFLINE`, when venya can't be asked),
  `runDiagnostic("os_info")` (reused for a minute, since each one starts a
  sandbox), `executeCommand` (+ `parseVenyaCommand` for the `--secret`
  prefix; refuses an executor venya doesn't list as active; says whether a
  timeout or failure happened before or after the command was sent).
- `venya-exception.filter.ts` — venya failures → HTTP, app-wide.

`venya/` — the lifecycle

- `venya.service.ts` — connect / sync / status / listSecrets / disconnect.
  The session is stored **once per environment** as a `VENYA_AGENT`
  credential with no `deviceId`. It is a *managed* credential: the generic
  credential routes and enrollment windows refuse to create one.
- `venya-local-session.ts` — reads the venya CLI's saved session and
  resolves the CA certificate (explicit path → `VENYA_CA_CERT` →
  `~/.config/venya-ca.crt` → system trust); only a regular file of
  certificate size is accepted.
- `venya.controller.ts`, `dto/venya-connect.dto.ts`, `venya.module.ts`,
  `venya-inventory.mapping.ts`.

Elsewhere: `devices/devices.service.ts` lets only venya sync create a
`VENYA_AGENT` device and refuses to edit one's address or protocols (the
address *is* the executor it stands for); `console/command-execution.service.ts`
runs a command over the first of the device's listed protocols that can
run one and has a credential (an SSH-only device behaves exactly as
before); `diagnostics/diagnostics.service.ts` asks a connector which
diagnostics it supports; `ai/ai-tools.registry.ts` and
`packages/mcp-server` each have two read-only venya tools; `apps/web` has
the Settings panel and venya-aware console hints.

## Security properties

- **The session token is a credential.** AES-256-GCM at rest through
  `CredentialsService`; never returned by any route, never logged, never
  in an audit entry, and scrubbed from every error message the client
  produces. The recommended connect path never sends it through the
  browser at all.
- **No plaintext, no unverified TLS.** https is required except on
  loopback. A private-CA core needs that CA's certificate; there is no
  "skip verification" setting. Redirects are not followed, so the token
  is only ever presented to the configured host.
- **An AI can look, not touch.** MCP and the native assistant can read
  status and secret *names*. Connecting, syncing and disconnecting are
  refused for an MCP actor server-side (403) and have no tool at all.
  Commands they propose on a venya device go through the same approval
  queue as SSH, and an approval is claimed atomically — two approvals
  arriving together execute once.
- **Which executor a device stands for is not editable.** Only venya sync
  creates a venya device; nobody — operator or approved AI edit — can turn
  another device into one or repoint one at a different executor.
- **Human authorization is never manufactured.** TRACE renews within the
  session venya granted and stops at venya's cap. A network failure is
  reported as unreachable and never clears the stored session.
- **Fail closed on inventory.** Only executors venya calls `active` are
  imported; a device becomes `ENROLLED` only after a real successful
  probe; an executor whose id collides with an existing non-venya device
  is left alone and reported; commands go only to active executors.
- **TRACE never asks for, stores, or handles a secret value.** venya
  injects secrets inside its sandbox and redacts exact matches from
  output. TRACE cannot enforce that a command doesn't print a secret in a
  transformed form — see "Console commands" above.

**Known limits of these properties**

- If a renewal's reply is lost in transit, venya has already rotated the
  token and nobody holds the new one. TRACE cannot recover that session;
  it reports "lost while it was being renewed" and a person logs in again.
- An approval binds a device *name*; the device is resolved when the
  approved action runs. For venya devices the binding guard above closes
  the redirect this allowed; for directly managed devices, an address
  edited between proposal and approval is still honoured. Binding
  approvals to a resolved target is planned with the access-route model
  (`docs/ARCHITECTURE.md`).
- `localhost` is trusted by name for plain http; a hosts file that points
  it elsewhere is not detected.

## What has been verified, and what has not

Three levels, in increasing realism. None of them involves a venya
executor or a hardware-key login.

**1. Unit tests** (mocked collaborators; run by `npm test`):
`apps/api` 67 suites / 577 tests, `packages/mcp-server` 32 tests — plus
`venya-transport.spec.ts` (the real HTTP/TLS transport over real loopback
sockets) and `venya.http.spec.ts` (the routes over real HTTP through the
real guard and validation pipe).

**2. Contract tests against venya's real server**
(`venya-contract.spec.ts`, 20 tests): TRACE's real client, transport,
registry and connector against venya's own FastAPI server and PostgreSQL
schema, unmodified. Confirms on the wire: the executor and secret list
shapes, 401 behaviour, renewal after idle expiry, **that renewal kills
the old token**, exactly one renewal under concurrent requests, two TRACE
processes sharing one stored session, the hard cap, revocation, venya's
permission and validation errors, and that an undeliverable command is an
error rather than a result.

**3. Full stack** (`venya-stack.spec.ts`, 12 tests): the real TRACE API
over HTTP — guard, validation, controllers, services, Prisma — on a real
PostgreSQL, against the same real venya server. Confirms: connect stores
ciphertext only and no token reaches a response or the audit log; only
active executors are imported and only a reachable one is enrolled; the
AI/person boundary; the device-binding and managed-credential refusals;
an AI-proposed command waits for approval and **two simultaneous
approvals execute it once**; a renewed token is written back and a
restarted API picks the session up; expiry, reconnect, revoked-executor
detection and disconnect; and that all 12 Prisma migrations, including
the `VENYA_AGENT` enum, apply to a real database.

Levels 2 and 3 are run by `apps/api/test/venya-contract/run.sh` (see its
README). They were run on 2026-11-28 in an isolated Linux environment:
**32 of 32 passed.** The venya session they use is created through
venya's own `SessionManager` on a throwaway database — it proves how
venya's API behaves, not that a person authenticated.

**Not verified by anything:**

- A real venya executor: command execution, secret injection, redaction,
  sandbox cold-start timing. No executor can run without `/dev/kvm`.
- A real FIDO2 login, and adopting the session the venya CLI saves.
- The web UI in a real browser (it is type-checked, linted,
  production-built, and the Settings panel was driven through its states
  under jsdom with a mocked API).
- Any of it on the Mac toolchain.

### Finish on the Mac

    cd apps/api
    npx prisma generate
    npx prisma migrate deploy          # adds the VENYA_AGENT enum value
    npm run typecheck && npm run lint && npm test
    cd ../../packages/mcp-server && npm run typecheck && npm test
    cd ../../apps/web && npm run typecheck && npm run lint

## Not built yet

- **Targets through venya as first-class devices.** Today the executor is
  the device, and reaching a target behind it means writing the
  `sshpass … ssh …` line yourself. Modelling "this switch is reached via
  that executor with that secret" needs a live venya deployment to design
  against, so it was deliberately left until one exists.
- **A live end-to-end run**: a venya core, one Linux executor VM
  (`/dev/kvm`), a real login.
- Stopping a command inside venya when TRACE times out or cancels — venya's
  API has no cancel; TRACE stops waiting and says so.
