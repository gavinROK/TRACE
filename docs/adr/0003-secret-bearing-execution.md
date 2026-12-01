# 0003 — Secret-bearing commands: who may write one, where the output goes

Status: accepted, implemented (Phase 4A). Changes what an AI can do
through TRACE; read "Consequences".

## Context

On a venya executor a command may be prefixed `--secret <key> --`.
venya injects the secret as a file inside the executor's sandbox and
removes exact copies of its value from the output. TRACE sends key
*names* only and never holds a secret value — that part is structural.

The output filter is not. A command that can read a secret can emit it
in any form it likes: base64, reversed, one character per line, over the
network, into a file. Exact-match redaction catches none of those. So
"the output is redacted" cannot be the reason it is safe to let an
untrusted author write such a command and read its output.

Until now TRACE's assistant and MCP tool descriptions told the model how
to write `--secret` commands, and their output flowed back into the
model's context — and so to the AI provider.

## Decision

The control is **who may author a secret-bearing command, and where its
output is allowed to exist** — not cleaning the output afterwards.

1. **Only a person can write one.** A command that names provider-held
   secrets is refused when an agent proposes it, and refused again in
   the engine if it arrives under an approval. Approval does not unlock
   it: the reviewer would be the only thing between a crafted command
   and the secret, on every command.
2. **Its output is not kept.** stdout and stderr of a secret-bearing run
   go back once, in the HTTP reply to the person who ran it, and are
   never written to the database. The history shows the run, its exit
   status, the secret key names used, and that output was not kept.
   Nothing remains for a later reader, a backup, or an AI tool to find.
3. **It is recorded as what it was.** The run is flagged
   `secretBearing`; the audit entry lists the key names (never values).
4. **TRACE's own scrubber stays what it always was**: hygiene on the way
   into AI context and the approval queue, documented as not a boundary.

Connectors state what a command asks of them through an optional
`inspectCommand()`; today only venya implements it. A provider added
later gets the same rules by implementing the same method.

## Consequences

- **A capability is removed.** An agent can no longer reach a downstream
  host by composing `--secret k -- sshpass … ssh …` itself. This is
  deliberate and it is a regression in reach until access routes land
  (Phase 4C): there, a person defines the route once (executor, target,
  which secret authenticates), the agent proposes a command *for the
  downstream device*, and TRACE composes the secret-bearing wrapper. The
  agent then authors only what runs on the target, where the secret is
  not in scope.
- A person who runs a secret-bearing command sees its output once. It
  is not in the history afterwards.
- The operator is trusted with the secrets venya's own RBAC lets them
  use. TRACE does not claim to contain a secret against a person who is
  entitled to run commands with it.
- TRACE's message for a failed secret-bearing run (session expired,
  executor offline) is TRACE's own text and is kept.

## Not covered

- What venya itself logs or retains (its audit records the command).
- Direct-SSH commands that happen to print secrets: indistinguishable
  from any other command. The scrubber runs before output reaches an AI.
- A secret pasted inline into a command by a person. Agents are refused
  (ADR 0001); people are trusted not to, and venya's own guidance says
  the same.

## Alternatives rejected

- *Trust redaction; keep the old behaviour.* Fails the stated
  requirement that redaction not be treated as containment.
- *Let agents propose them, withhold only the output.* The command can
  still send the secret elsewhere; the approver becomes the control.
- *Store the output encrypted.* Still retained, still readable by every
  operator and every restore.
- *An opt-in setting to restore agent-authored secret commands.* A
  switch that turns the model off; routes restore the capability without
  it.

## Verification

- Unit: `execution-binder.service.spec.ts`,
  `command-execution.service.spec.ts`.
- Integration, real venya server (`venya-stack.spec.ts`): an MCP
  proposal naming a secret is refused and nothing is queued; a person's
  secret-bearing run is flagged and stores no output.
- Not verified: an actual secret flowing through an actual executor —
  no executor can run in the development sandbox. Live step L7 in
  the project's working notes.
