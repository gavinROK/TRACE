# Execution-integrity integration suites

```bash
PG_ADMIN_URL=postgresql://<user>@127.0.0.1:5432/postgres ./run.sh
```

Two suites, both against real components:

| Suite | Real | Not real |
|---|---|---|
| `ssh-connector.sshd.spec.ts` (10 tests) | TRACE's SSH connector, the ssh2 library, an OpenSSH server, real processes on the target | The network (loopback); password authentication; lab hardware |
| `execution-stack.spec.ts` (31 tests) | The TRACE API over HTTP, the access guard, validation, every service, PostgreSQL, the SSH protocol, an API restart | The network (loopback); the operator (a password-only test account); the agent (the MCP service token calling the routes the MCP server calls) |

## What it needs and what it touches

- A PostgreSQL you can create a database on. It creates and uses **one
  database, `trace_exec_stack_test`**, and truncates tables in it. The
  spec refuses to run against a database whose name does not end in
  `_test`.
- An `sshd` binary (`TRACE_SSHD_BIN`, default `/usr/sbin/sshd`). It
  starts throwaway servers on loopback, unprivileged, each with its own
  host key, its own authorized key and its own temp directory. They
  accept only the key generated for that run and can only log in the
  user running the tests. Commands the tests send run as that user, and
  write only under those temp directories.

Nothing is installed, no existing SSH configuration is read or changed,
and no port outside loopback is opened.

## What it does not tell you

That anything works against a particular device, across a real network,
or through a venya executor. Those are the live checks in
the project's working notes.

`npm test` skips both suites (they are gated on `TRACE_SSHD_BIN` and
`TRACE_STACK_DATABASE_URL`), so a plain test run stays hermetic.
