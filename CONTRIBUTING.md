# Contributing

Thank you for looking. TRACE is a small project with a narrow rule: it
holds credentials and runs commands on other people's machines, so
correctness and honesty about what is tested come before features.

## Before you write code

- For anything larger than a fix, open an issue first and say what you
  want to change and why. It saves you writing something that cannot be
  merged.
- **Security problems do not go in issues** — see `SECURITY.md`.
- Read `docs/ARCHITECTURE.md` and the decision records in `docs/adr/`.
  A change that contradicts one needs a new record, not a quiet edit.

## Setting up

Node.js 22, npm, and PostgreSQL 16 (or Docker).

```sh
npm install
cp apps/api/.env.example apps/api/.env      # then edit it
cd apps/api && npx prisma migrate dev && cd ../..
npm run dev --workspace apps/api            # the API, on :4000
npm run dev --workspace apps/web            # the interface, on :3000
```

To look at the interface without a network of your own:

```sh
cd apps/api && npm run prisma:seed:demo     # an invented network on documentation addresses
```

## What a change must pass

```sh
npm run lint && npm run typecheck           # every workspace
npm test --workspace apps/api               # unit tests
npm test --workspace packages/mcp-server
npm test --workspace apps/web               # component tests (Vitest, jsdom)
```

Two more suites need real services and are run before a release, and
for any change to execution, access, authorization or the interface:

- `apps/api/test/execution-stack/run.sh` — the API against a real
  PostgreSQL and a real SSH server.
- `npm run test:e2e:app --workspace apps/web` — the application in a
  real browser against a real API and database.

`deploy/test/run-on-mac.command` runs all of it on a Mac with Docker.

## What we ask of a change

- **Say what kind of test proves it.** A mocked test, a real-protocol
  test, a container test and a run against real hardware are different
  claims. Do not describe one as another, and do not describe something
  as working that was not run.
- **Never weaken a check to make a test pass.** If authentication,
  authorization, host-identity verification or redaction is in the way
  of a test, the test is wrong.
- **No secrets, real addresses or real hostnames** in code, tests,
  fixtures, logs or screenshots. Use `example.test`, and addresses from
  192.0.2.0/24, 198.51.100.0/24 or 203.0.113.0/24.
- **New routes are closed by default.** Every state-changing route
  states the permission it needs (`@Requires(...)`); the permission
  table in `permission-surface.spec.ts` is reviewed, not regenerated.
- **Nothing an AI or MCP client can reach may approve, enroll a
  credential, accept an identity or answer a prompt.**
- Write for the person who reads it next: plain words in messages and
  comments, and a comment where the reason is not obvious from the code.

## Licence

TRACE is MIT-licensed. By contributing you agree that your contribution
is licensed under the same terms.
