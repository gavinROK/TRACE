# Security

TRACE holds credentials for the machines it manages and can run commands
on them. A flaw here matters more than in most software. Reports are
welcome and are read.

## Reporting a vulnerability

**Please do not open a public issue for a security problem.**

Use GitHub's private reporting: on the repository page, **Security →
Report a vulnerability**. That opens a private advisory only the
maintainers can see.

Include what you can of: the version (`VERSION`, or the commit), how
TRACE is deployed, what you did, what happened, and what you expected.
A proof of concept helps; a working exploit against someone else's
installation does not — test only against an installation you own.

You should get an acknowledgement within a week. This is a small
project: there is no bounty, and no guaranteed time to a fix, but you
will be told what is happening, and credited in the release notes if you
want to be.

## What is in scope

- Anything that lets someone read a stored credential, or get one
  presented to a host nobody accepted.
- Anything that lets a person or a program do what their role or token
  does not allow, or reach another organization's or environment's data.
- Anything that lets an AI or MCP client approve its own proposal,
  enroll a credential, accept a host identity, or answer a prompt meant
  for a person.
- Anything that runs a command, or a different command, without the
  approval that was given for it.
- Secrets in logs, in the audit record, in API responses, or in what is
  sent to a language model.
- Discovery or probing outside the networks an operator authorized.
- The deployment itself: the containers, the front end, backup and
  restore, the installer script.

## What TRACE is designed to guarantee

The short form; the reasoning is in `docs/adr/` and
`docs/ARCHITECTURE.md`.

- **Credentials** are encrypted at rest with a key that is not in the
  database, are never returned by any API, and are never shown to a
  language model or an MCP client (ADR 0003, 0006).
- **A credential is presented only to a host identity a person
  accepted.** There is no trust on first contact; a changed identity is
  refused and nothing is sent (ADR 0011).
- **Authorization is decided by the server on every request** and is
  closed by default: a route nobody annotated is refused. What the
  interface shows or hides is a courtesy (ADR 0013).
- **A program is never a person.** Whatever a token is given, it cannot
  approve, enroll a credential, or decide what is trusted (ADR 0004,
  0013).
- **An approval is bound to exactly what it would do**, and expires
  (ADR 0001).
- **Discovery stays inside authorized networks**, guesses no passwords,
  and treats everything a device says about itself as a claim
  (ADR 0009, 0012).

## Known limitations

These are known, written down, and not yet fixed —
`docs/KNOWN_LIMITATIONS.md`. A report that one
of them is worse than described is still a useful report.

## Supported versions

Only the latest release is supported. TRACE is pre-1.0: upgrade notes
are in `docs/UPGRADING.md`.
