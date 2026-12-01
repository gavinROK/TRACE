# 0007 — System Autonomous Prompting (SAP): lifecycle and capability negotiation

Status: **accepted — MVP built** (`apps/api/src/infra/sap/`, the device
panel's "What TRACE needs" card, the Attention view). See "What is
built" at the end; the design below is unchanged.

## What SAP is

The subsystem that takes a resource from "something answered on the
network" to "TRACE can manage it", asking a person only for what is
missing and only when it is missing. It is deterministic: AI may suggest
what a device is or phrase a prompt, but it never decides what is
trusted, never sees a credential, and never authorizes anything.

## Six stages, kept separate

| Stage | Question | State it produces | Who may advance it |
|---|---|---|---|
| Discovery | Is something there? | `InfraDevice` (DISCOVERED), evidence with source and confidence | scanner, provider sync, a person |
| Identity | What is it, and is it the same thing as last time? | host identity on a route; stable device identity | first contact (trusted), a person (verified) |
| Enrollment | May TRACE manage it, and how? | an access route with a credential | **a person only** |
| Authentication | Can TRACE prove itself to it now? | a session / successful contact | TRACE, with the route's credential |
| Authorization | May *this caller* do *this* to it? | policy decision, approval | policy; a person for agent proposals |
| Execution | Do it, bounded and recorded | run / session, audit | the engine |

Exists today: discovery (subnet scan, port hints, Proxmox guests, venya
executors), identity and enrollment state on `InfraAccessRoute`
(ADR 0006), authorization for agent proposals (ADR 0001, 0004), the
execution engine (ADR 0002). Missing: the thing that walks a resource
through the stages and knows what to ask.

## Capability registry

Each connector declares, as data:

```ts
interface CapabilityDescriptor {
  protocol: InfraManagementProtocol;
  /** How to tell, without credentials, that a host speaks this. */
  detect: { tcpPorts?: number[]; udpPorts?: number[]; probe?: "ssh-banner" | "tls-cert" | "http-fingerprint" };
  /** What it can do once enrolled. */
  capabilities: ("health" | "metrics" | "command" | "action" | "diagnostics" | "web-admin" | "inventory")[];
  /** Ways to authenticate, each with exactly the fields it needs. */
  authMethods: { id: string; label: string; fields: PromptField[]; next?: string /* e.g. MFA step */ }[];
  /** What identity the far end can prove (pinned on the route). */
  hostIdentity: "ssh-host-key" | "tls-certificate" | "none";
}
```

Adding a device family is adding a descriptor, not a workflow.

## The prompt

`SapService.next(deviceId)` returns the single next step for a resource:
`{ stage, status: "ready" | "needs-input" | "blocked", prompt? }` where
a prompt is `{ reason, method, fields[] }` — only the fields of the
chosen method. It is computed from state (route, credential, identity,
capability evidence), so it is resumable and the same in the browser,
the CLI (`trace pending`) and MCP (an agent sees *that* input is needed
and why — never the field values).

Answers go through the existing human-only enrollment path; secrets are
encrypted on receipt and never returned. Progressive authentication is a
chain of methods (`next`), each its own prompt.

## Rules carried over

No credential guessing; no scanning outside authorized scopes
(`assertAuthorizedTarget` exists); no automatic privilege elevation;
agents may trigger probes and propose, never enroll.

## Build order

1. Descriptors for the four existing connectors; `GET …/devices/:id/next-step`.
2. Evidence model for discovery (source, confidence, first/last seen).
3. UI: one "what TRACE needs" card per device; `trace pending` in the CLI.
4. TLS-certificate identity for HTTPS/Proxmox routes (closes D-06).

## What is built (MVP, 29 Nov 2026)

- **Descriptors** for SSH, the Proxmox API and SNMPv3 (venya is
  provider-managed): each way of signing in with exactly its fields
  (`capability-descriptors.ts`). An answer carrying a field the chosen
  method does not have is refused, not stored.
- **`next(device)`**, computed from recorded state only — address, what
  a port check saw, the access routes — never from a network call and
  never from a model. `GET …/devices/:id/next-step`, `GET …/pending`.
  Readable by an agent (reasons and field names); every POST is for a
  person.
- **Look** (`…/next-step/probe`): knocks on the management ports TRACE
  knows, inside an authorized network (ADR 0009); what answered is kept
  on the device as evidence, and identification from it is labelled
  inferred.
- **See who answers before sending anything** (`…/next-step/identity`):
  the SSH connector reads the host key by refusing the handshake as
  soon as the key is seen — no username, no credential. For a direct
  SSH route with no identity on record, an answer must carry the
  identity the person was shown; it is recorded before the credential is
  stored, so a different machine answering a moment later gets nothing.
- **Answer** (`…/next-step/answer`): refused unless TRACE is asking;
  stored for that device only; proven with one real sign-in on that
  route; a credential the host refuses is discarded, one for a host that
  could not be reached is kept. Success marks the device enrolled.

Verified: 36 unit tests; on real PostgreSQL and a real OpenSSH server
(sandbox and the Mac) — the whole flow, including that looking triggers
no authentication attempt on the server, that a refused credential
leaves nothing stored or logged, and that a key which *would* have been
accepted is never offered to a host with a different identity; 8
scenarios of the card in a simulated browser. Not yet done by a person
in a real browser against a real device.

Not built: evidence with source/confidence/first-last-seen as its own
model; TLS-certificate identity for HTTPS routes (D-06); progressive
(multi-step) authentication; `trace pending` in a CLI.
