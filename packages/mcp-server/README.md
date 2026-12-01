# @trace/mcp-server

An MCP (Model Context Protocol) server that exposes TRACE's infrastructure
control plane to Claude Code, Claude Desktop, or any other MCP client. It
is a thin client over TRACE's own REST API — every tool call here goes
through the exact same backend code (connectors, credential decryption,
audit logging) as the browser console. It never builds a separate
management implementation, and it never has access to a raw stored
credential: TRACE's API responses never include one.

**No Anthropic API key or API credits required.** This is a separate
integration surface from TRACE's own optional native AI assistant (see
`docs/ARCHITECTURE.md`'s "Two AI integration surfaces") — MCP uses
whatever Claude subscription/login your MCP client (Claude Code, Claude
Desktop) already has.

This package is the **bridge**: a small program an MCP client starts on
your computer, which speaks MCP to the client over stdio and HTTPS to
your TRACE. You do not build it, and you do not need this repository to
use it — every TRACE installation serves the bridge that goes with it.
To connect a client, see [Connecting a client](#connecting-a-client).

## Tools

| Tool | What it does | Gated? |
| --- | --- | --- |
| `trace_list_environments` | List every infrastructure environment. | read-only |
| `trace_list_devices` | List devices in one environment. | read-only |
| `trace_list_unenrolled_devices` | Devices discovered but not yet enrolled. | read-only |
| `trace_get_topology` | Get the device graph (nodes + verified/inferred edges). | read-only |
| `trace_get_device` | Full detail for one device. | read-only |
| `trace_get_vm_inventory` | VMs/containers hosted on a given hypervisor device. | read-only |
| `trace_get_capabilities` | Just a device's supported capabilities. | read-only |
| `trace_get_health` | Check a device's reachability. A read-only connection is answered from the last recorded state (`checkedNow: false`): making TRACE contact a device is more than reading. | read-only |
| `trace_get_metrics` | Historical metric samples for a device. | read-only |
| `trace_get_logs` | The environment's audit log. | read-only |
| `trace_list_alerts` | Honestly reports TRACE has no alerting engine yet, plus the closest available signals. | read-only |
| `trace_execute_command` | **Propose** running a command on one device, over its command transport (SSH, or a venya executor — where the command is one absolute-path binary). TRACE refuses a proposal it cannot bind to a target, one containing an inline secret, and one that names venya secrets (`--secret`); the approval covers the device as reached at proposal time and lapses after ~15 minutes. | **approval required** |
| `trace_execute_group_command` | **Propose** running a shell command across multiple devices. | **approval required** |
| `trace_perform_action` | **Propose** start/stop/reboot a VM, etc. | **approval required** |
| `trace_get_pending_action_status` | Check whether a proposed action above has been approved/rejected yet. | read-only |
| `trace_get_operation_status` | Check the status of a previously started (and approved) command run. | read-only |
| `trace_diagnose_device` | Explain exactly why a device isn't connected (missing address, missing credential, unreachable) instead of a generic error. | read-only |
| `trace_detect_local_network` | Detect TRACE's own machine's active interface, subnet, and default gateway. | read-only |
| `trace_scan_network` | Scan a subnet for devices (ARP + optional nmap ping sweep, no port scanning). | read-only |
| `trace_update_device` | Update a device's non-secret settings (name, IPs, port, protocols, tags, notes) — never accepts a credential. | **approval required** |
| `trace_run_diagnostic` | Read-only inspection on a device: OS info, CPU/memory/disk, network interfaces, service status, system logs, process list, package inventory, firewall rules, filesystem info, or a structured security-posture assessment. SSH hosts support all of them; a venya executor supports `os_info` only. | read-only |
| `trace_request_credential_enrollment` | **Propose** a temporary 5-minute window for a human to enroll a credential — the secret never passes through this tool, this client, or TRACE's API in either direction. Disabled unless `TRACE_CREDENTIAL_ENROLLMENT_ENABLED=true`. | **approval required** |
| `trace_get_credential_enrollment_status` | Check the status of the most recent enrollment window for a device (authorized/completed/expired/revoked). Never returns a secret. | read-only |
| `trace_onboard_device` | **Propose** discovering + configuring a device by IP: port-probe hints, inventory import/dedupe, protocol candidates TRACE actually has a connector for. Never claims a protocol is supported just because its port is open. | **approval required** |
| `trace_verify_device_onboarding` | Run a real connectivity test with the device's stored credential; only marks it ENROLLED (enabling scheduled polling) if that test actually succeeds. Distinguishes auth/unreachable/host-key failures on a best-effort basis. | read-only |
| `trace_get_venya_status` | Whether the environment is connected to a venya core, whether the human-authorized session is still usable (`active` / `expired` / `unreachable` / `not_connected`), and venya's executors. Never returns a credential. | read-only |
| `trace_list_venya_secrets` | Names and descriptive metadata of the secrets venya holds, so the user can be told which secret exists for what — never a value (venya's API cannot return one). A command that uses one can only be written and run by a person in TRACE. | read-only |

There is deliberately **no** tool to connect, re-authenticate, sync, or
disconnect venya. Those store or discard a session a person authorized
with a hardware key, so TRACE refuses them for an MCP client server-side
(403) — do them in TRACE under Settings → venya.

**The six "approval required" tools never execute anything directly.**
Calling one creates an `AiPendingAction` row and returns
`{ pending: true, pendingActionId, classification, message }` instead of
a result — a human must approve it from TRACE's own web UI (Settings →
Pending approvals) before it runs. This is enforced by TRACE's backend
(`ConsoleController`/`ActionsController`/`InfraDevicesController` each
check the caller's actor, independent of any `confirm` flag the tool
call itself sends), not by
this package or by trusting the calling client to ask first — see
`docs/ARCHITECTURE.md`'s "MCP integration" section for why. Poll
`trace_get_pending_action_status` (or just ask the user to check TRACE)
to see the real outcome once approved. This is the exact same approval
queue, and the exact same `AiPendingAction` database rows, that TRACE's
native chat assistant's own administrative/destructive tool calls use —
one shared security control, not two.

SSH hosts now support structured diagnostics (`trace_run_diagnostic`) and
a curated set of administrative actions through `trace_perform_action`
(`service_start`/`service_stop`/`service_restart`/`service_enable`/
`service_disable`/`package_install`/`reboot`) — see
`docs/ARCHITECTURE.md`'s "Infrastructure execution framework" section
for the full catalog, the identifier-allowlist validation that makes
interpolating a service/package name into a shell command safe, and
what's deliberately out of scope (arbitrary firewall-rule edits, a write
path for any protocol besides SSH).

Not implemented (see the root README's "Current limitations"):
interactive terminal sessions, importing a discovered candidate into inventory (use the UI's Discover My Network flow for that — it needs an explicit per-candidate choice, which doesn't fit a single tool call well), VM/container provisioning, Windows/WinRM or Docker API management, Docker container inspection, SFTP, HTTP/DNS/TLS website diagnostics.

## Connecting a client

In TRACE: **Settings → Integrations → Connect a client.** Choose the
client (Claude Desktop, Claude Code, or another MCP client), the
environments it may see, and what it may do — *Read only* is the
default. TRACE shows one command. Run it in a terminal on the computer
the client is on. That is all; restart Claude Desktop afterwards.

The command:

1. downloads the installer and the bridge **from your TRACE** — over a
   verified connection: where your TRACE uses its own certificate
   authority, the authority's certificate is part of the command;
2. finds Node.js 18+ on the computer (it does not install it);
3. exchanges the **setup code** in the command for this connection's
   access. The code works once, for 15 minutes. The token it is
   exchanged for goes straight into
   `~/.trace/mcp/<host>/<connection>/token` (readable only by you) — it
   is never shown, pasted or put in a client's configuration;
4. checks the connection end to end and says what is wrong if anything
   is;
5. adds one entry to the client — Claude Desktop's
   `claude_desktop_config.json` (copied aside first, nothing else in it
   changed), or Claude Code through `claude mcp add` (user scope).

What a client's configuration ends up with contains no secret:

```json
{ "mcpServers": { "trace": {
  "command": "/path/to/node",
  "args": ["~/.trace/mcp/<host>/<connection>/trace-mcp.cjs", "serve", "--dir", "~/.trace/mcp/<host>/<connection>"]
} } }
```

**Another MCP client:** choose "Another MCP client"; the command
connects and prints that entry for you to add wherever the client keeps
its servers.

**Windows:** there is no installer script yet, and this path has not been
run on Windows — only its parts are unit-tested. In PowerShell, download
the bridge from your TRACE and run it with the setup code from the
interface (add `--cacert <file>` with the certificate from
`https://<your TRACE>/trace-ca.crt` if it uses its own authority):

```powershell
curl.exe -o trace-mcp.cjs https://<your TRACE>/trace-api/infra/mcp/bridge.cjs
node trace-mcp.cjs connect --url https://<your TRACE>/trace-api --code <setup code> --client claude-desktop
```

### Afterwards

| To | Do |
| --- | --- |
| See whether a connection works, and why not | `node ~/.trace/mcp/<host>/<connection>/trace-mcp.cjs check` (the connect command prints the exact line) |
| Renew access (90 days by default) or move to a new token | Settings → Integrations → the connection → **Connect again**, run the new command. The old token works until then, and never after. |
| Take access away | Settings → Integrations → **Revoke**. Immediate. |
| Clear old entries from the list | **Delete**, on a connection that was revoked, has expired or was never connected. One that still works must be revoked first. |
| Let a client propose changes | Make a connection with *Read, check and propose*. A proposal waits for a person in TRACE; the client cannot approve it. |

`check` reports the first stage that fails — reach TRACE, sign in,
versions, read — and what kind of failure it is:

| Kind | Usually means |
| --- | --- |
| `dns` / `network` | The name is unknown from this computer, or nothing answers there (TRACE stopped, another network, a firewall). |
| `tls` | The certificate is not trusted here. With TRACE's own authority: copy the whole command again — it carries the certificate. |
| `routing` | Something answered, but not TRACE's API: the address is missing its path (`/trace-api` in a container install). |
| `authentication` | The token is not recognized by *this* TRACE, was revoked, or has expired. Connect again. |
| `authorization` | The connection works but was given less than the request needs. |
| `compatibility` | The bridge and TRACE are of different versions. Connect again to get the bridge that TRACE serves. |

### Running the bridge yourself

```
trace-mcp connect --url <API address> --code <setup code> [--cacert <file>]
                  [--client claude-desktop|claude-code|all|none] [--name trace] [--dir <directory>]
trace-mcp check   [--dir <directory>] [--json]
trace-mcp serve   [--dir <directory>]        # what an MCP client starts
trace-mcp version
```

Without `--dir`, `check` and `serve` read `TRACE_API_URL`, one of
`TRACE_TOKEN_FILE` / `TRACE_TOKEN`, and optionally `TRACE_CA_FILE` from
the environment. Certificate verification cannot be turned off, and a
token is only ever sent over HTTPS — or over plain HTTP to this same
computer, for an API run from source.

### Developing TRACE itself

With the API run from source (`npm run dev --workspace apps/api`), build
the bridge the API hands out once — `npm run bundle --workspace
packages/mcp-server` — and connect from Settings → Integrations exactly
as above; the command then uses the address your browser uses.
`npm run dev --workspace packages/mcp-server -- serve` runs the bridge
from source against a connection made earlier (`--dir`).

### The shared token (older installs)

Before 0.11 every MCP client shared one token from TRACE's
configuration (`TRACE_MCP_SERVICE_TOKEN`; in a container install,
`deploy/secrets/mcp_service_token` — **not** `apps/api/.env`, which a
container never reads). It still works where it is configured, and
`TRACE_MCP_READ_ONLY=true` still limits it to reading. It has no name,
no scope and no expiry, and cannot be taken from one client without
taking it from all: replace it with connections, then set
`TRACE_MCP_SHARED_TOKEN=off`. New installs start with it off. See
`docs/adr/0016-mcp-connections.md`.

## What is verified, and at what level

- **Unit** (`npm test --workspace packages/mcp-server`): the MCP
  protocol wiring against a real `@modelcontextprotocol/sdk` client over
  the SDK's in-memory transport (tool discovery, the approval-gated
  tools passing through `{pending: true, …}`, read-only degradation);
  failure diagnosis; configuration merging with backups.
- **Real protocol**: `src/bridge.e2e.spec.ts` runs the bridge against a
  real HTTPS server with its own certificate authority (made with
  `openssl` for the run). In `apps/api`'s execution-stack suite, the
  documented command is run as written against the real API on a real
  PostgreSQL: installer and bridge downloaded from the API, a client
  configuration merged, and a real MCP client over real stdio.
- **Containers**: `deploy/test/deployment-test.sh` ("connecting an MCP
  client") does the same through the real proxy, with certificate
  verification against the installation's own authority, and checks
  read-only refusal, proposals, rotation and revocation.
- **Live with the Claude apps**: connected to one real Claude Desktop on
  macOS by this workflow (1 Dec 2026), which read environments, devices,
  topology, health, alerts, guest inventory and capabilities through a
  read-and-propose connection. Not yet run: a proposal made from the
  Claude application and approved in TRACE, Claude Code, and Windows. A
  scripted MCP client is not Claude, and is not reported as it.

## Known limitation

`server.tool(...)`'s real type signature in the installed SDK version is a
heavily-overloaded generic. Registering more than a handful of
object-schema tools against it directly sent `tsc` into a multi-minute (and
occasionally stack-overflowing) type-inference blowup. `src/server.ts`
works around this by narrowing `server.tool` to one simple, non-generic
call shape via a single type assertion — the runtime behavior is identical
(zod still validates every argument), only the compile-time inference is
avoided.
