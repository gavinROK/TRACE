# 0002 — Every command run is bounded; lost runs are marked, not guessed

Status: accepted, implemented (Phase 4A).

## Context

Found while reviewing the execution path:

- The assistant/MCP path passed `timeoutMs` to the engine unvalidated;
  only the browser DTO checked it.
- The SSH connector accumulated stdout/stderr without limit.
- On timeout or cancel the SSH connector closed the connection but did
  not end the remote process. Against a real OpenSSH server a
  timed-out `sleep 300` kept running (reproduced; see Verification).
- Nothing limited how many commands ran at once.
- A run in flight when the API stopped stayed `RUNNING` forever.
- Command length and group size were unbounded.

## Decision

| Bound | Rule |
|---|---|
| Time | Timeout clamped to 1–300 s in the engine, for every caller. A backstop stops waiting `timeout + 5 s` after the start even if a connector ignores its own timeout. |
| Output | 1,000,000 bytes per stream, enforced where it is produced (SSH: bounded accumulation; venya: capped) and again where it is stored. Truncation is stated in the output. |
| Input | Command ≤ 16,384 characters; a group ≤ 64 devices. |
| Concurrency | Per device (`TRACE_MAX_CONCURRENT_COMMANDS_PER_DEVICE`, default 2) and per API process (`TRACE_MAX_CONCURRENT_COMMANDS`, default 16). Over the limit a command is **refused with 429**, not queued. |
| Cancellation | Human-only, environment-scoped, audited. Over SSH TRACE asks the server to kill the process, then closes; through venya it stops waiting and says the command may still be running. |
| Recovery | A run still `RUNNING` after `start + timeout + 20 s` that this process is not executing is marked `INTERRUPTED` — at start-up, every minute, and when someone tries to cancel it. |

`INTERRUPTED` means TRACE lost track of the run. It is never recorded as
succeeded or failed, because TRACE does not know which.

Refusing rather than queueing is deliberate: a queue hides load, keeps
HTTP requests open, and makes "when will this run" unanswerable; a
refusal is immediate and the caller decides.

## Consequences

- A graceful shutdown aborts runs in flight; each records `CANCELLED`.
- The interrupted-run rule is time-based, not "this process just
  started", so it stays correct if more than one API process ever shares
  the database. The cost: after a crash a lost run reads `RUNNING` until
  its own time limit passes (at most ~5.5 minutes).
- Concurrency counters are per process. Horizontal scaling needs a
  shared limiter (the project's working notes D-09).
- Partial output is now returned on timeout and cancel (it used to be
  discarded).

## Verification

- Unit: `output-limits.spec.ts`, `command-execution.service.spec.ts`,
  `ssh-connector.spec.ts`.
- Integration, real OpenSSH (`ssh-connector.sshd.spec.ts`): 60 MB
  printed, ≤ 1 MB kept, process memory flat; a timed-out and a cancelled
  command are gone from the process table afterwards. With the kill
  request removed both tests fail — the remote process survives.
- Integration, full stack (`execution-stack.spec.ts`): timeout, output
  bound in the database, third concurrent command refused, group partial
  failure, cancel, graceful shutdown mid-command, a lost run marked
  `INTERRUPTED` on restart, an abandoned HTTP request still completing
  its record.
- Not verified: behaviour under real packet loss or a network partition
  (everything above is loopback), and SSH servers older than OpenSSH 7.9,
  which ignore the kill request.
