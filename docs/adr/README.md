# Architecture decision records

One file per decision that would be expensive to rediscover: what was
decided, why, what was rejected, and what it costs. A record is never
edited to say something different — a later decision gets its own file
and marks the earlier one superseded.

| # | Decision | Status |
|---|---|---|
| [0001](0001-approval-binding.md) | An approval is bound to exactly what it would do, and expires | Accepted, implemented |
| [0002](0002-execution-limits.md) | Every command run is bounded in time, output and concurrency; lost runs are marked, not guessed | Accepted, implemented |
| [0003](0003-secret-bearing-execution.md) | Secret-bearing commands: who may write one, and where the output goes | Accepted, implemented |
| [0004](0004-agent-surface-deny-by-default.md) | The MCP service token is denied every state-changing route not explicitly opened to it | Accepted, implemented |
| [0005](0005-access-resolver.md) | One resolver decides how a device is reached; it is the seam access routes will replace | Accepted, implemented |
| [0006](0006-access-routes.md) | Access routes: the only thing that presents a credential; host identity lives on the route | Accepted, implemented |
| [0007](0007-system-autonomous-prompting.md) | System Autonomous Prompting: six lifecycle stages, a capability registry, one computed next step | **Accepted — MVP built** |
| [0008](0008-reproducible-deployment.md) | Reproducible deployment: one host, containers, HTTPS only, files for secrets, migrate-before-start | **Accepted** |
| [0009](0009-discovery-scopes.md) | Discovery only inside networks the operator authorized; no host tools needed | **Accepted** |
| [0010](0010-attention-settings-and-plan.md) | Interface by purpose: Attention for what waits on a person, Settings by owner, a plan seam for subscriptions | **Accepted** |
| [0011](0011-accepted-host-identity.md) | A credential is presented only to a host identity a person accepted; no trust on first contact; a reset trusts nothing | **Accepted** |
| [0012](0012-device-identity.md) | What a device is: stored evidence, a classification by rule with its confidence and reasons, a person's word above both; recognizing a device is bookkeeping, never trust | **Accepted** |
| [0013](0013-organizations-roles-and-programs.md) | Who may see and do what: organizations own environments, people have a role in each, programs get their own limited tokens; enforced by the server, closed by default | **Accepted** |
| [0014](0014-interface-design-system-and-web-tests.md) | The interface: one design system in tokens, navigation by purpose, a device as a workspace; component tests and a real-browser walk-through in the repository | **Accepted** |
| [0016](0016-mcp-connections.md) | Connecting an MCP client: one connection per client made by a person, read-only by default; a single-use setup code instead of a token in anyone's hands; the installation serves its own bridge and installer; certificate verification never turned off; stdio through a local bridge, Streamable HTTP evaluated and deferred | Accepted, built |
| [0017](0017-topology-arranged-by-people.md) | The topology: branches from recorded relationships; a connection may be drawn by a person and only by a person, and says so; where devices are put is kept per environment; TRACE never invents a link | Accepted, built |

Earlier decisions recorded in `docs/ARCHITECTURE.md` before this
directory existed: *Access model* (protocol vs. route; routes created
only by people) and *Privileged-access gateway: direction* (a thin
session broker in TRACE; see the project's working notes).

## Writing one

Context (what forced the question) → Decision → Consequences (including
what got worse) → Alternatives rejected, with the reason → How it is
verified, naming the level: unit, contract, integration, or live.
