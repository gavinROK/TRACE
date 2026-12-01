# 0014 — The interface: one design system, navigation by purpose, and tests that live in the repository

Status: **Accepted** (30 Nov 2026). Code: `apps/web/app/globals.css`,
`apps/web/components/ui/`, `apps/web/components/shell/`,
`apps/web/test/`, `apps/web/e2e-app/`.

## Why

The interface had grown one panel at a time. Three things were wrong:

1. **No shared vocabulary.** Every component chose its own greys, blues,
   radii and font sizes from the raw palette. Two buttons that did the
   same job looked different; a dialog, a menu and a tab strip were each
   hand-built, with keyboard and focus behaviour that differed or was
   missing.
2. **Navigation by implementation.** "Devices", "Monitoring", "Console",
   "AI Assistant" and a link to an unrelated legacy page sat side by
   side. A device's page was one long scroll in which the conclusion
   ("what is this?") and the machinery (routes, credentials, forms)
   had equal weight.
3. **Nothing in the repository tested it.** The component tests ran in a
   throwaway harness outside the repository (D-22), and no test ran the
   application in a browser against a real API.

Roles (ADR 0013) and device identity (ADR 0012) also had no interface at
all (D-37): they existed as an API.

## Decision

### A small design system, in tokens

Colour, type, spacing and radius are named once, as Tailwind v4 theme
tokens in `globals.css` — `canvas`, `panel`, `raised`, `line`, `fg`,
`muted`, `faint`, `accent`, `ok`, `warn`, `danger` and their soft and
line variants; a type scale from 11 px to 20 px; radii of 4, 6 and 8 px.
No component uses a raw palette colour. (The surface colour is `canvas`,
not `base`: `text-base` is already a font size.)

The look is deliberately quiet: one accent, no gradients, hairline
borders rather than cards inside cards, 13–14 px text, tabular numerals
where numbers line up. Colour means something — green, amber and red are
states, never decoration.

### Primitives from a maintained library, wrapped once

Dialog, menu, tabs and tooltip come from Radix UI (MIT) — focus
trapping, escape, arrow keys, roving focus and ARIA are theirs, not
re-implemented. Icons are lucide (ISC). `components/ui/` wraps them with
the tokens and exports the only buttons, fields, banners, tables,
dialogs, menus and tabs the application uses. A field's label, hint and
error are tied to its control by `Field`, so they cannot be forgotten.

### Navigation by purpose

**Overview · Attention · Infrastructure · Topology · Activity**, then the
tools that open *beside* the work rather than replacing it — **Terminal**,
**Assistant** — and **Settings**. "Monitoring" is gone (its numbers are
on the Overview and on each device); the legacy developer-intelligence
page is still served at `/dev-intel` but no longer linked.

Nothing is listed that does not exist. "Security" and "Organization"
were considered as top-level items and rejected for now: what they would
hold today lives in Activity (the record) and Settings → People and
access; an empty page is worse than no page.

### A device is a workspace, not a scroll

Opening a device shows a header (name, what it is, state, the two or
three things one does most) and four tabs: **Overview** (what TRACE needs
next, what the device is and why, its facts), **Access** (routes and
credentials), **Storage** (read on request, read-only), **Settings**
(name, kind, addresses). The conclusion comes first; the machinery is
one click away.

What a device *is* is never shown bare. Beside the label: how sure TRACE
is, the reasons, what to know before relying on it, the observations
underneath, and whether a person set it — in which case that stands and
TRACE's own reading is shown beside it, not instead of it.

### The interface offers what the role allows; the server decides

`AccessProvider` reads the signed-in person's permissions for the
environment from the API and components ask `can("…")` before offering a
control. This is a courtesy and is documented as one: every permission
is decided again by the server on every request (ADR 0013). If the
permissions cannot be read, the interface offers nothing that changes
anything — it does not assume the person may do everything.

### Tests in the repository, at two levels

- **Component tests** (`npm test --workspace apps/web`): Vitest, jsdom
  and Testing Library; real components, with the network replaced by
  `test/api.ts`. That fake fails a test for any request no test answered
  and for any request sent without the session cookie. The tests assert
  behaviour a person or a reviewer would care about: nothing is
  presented before an identity was seen, a secret is gone from the page
  after it is sent, a token is shown once, a viewer is not offered the
  terminal, an unknown disk verdict is never called healthy.
- **Browser tests** (`npm run test:e2e:app --workspace apps/web`):
  Playwright drives a real browser against the real API and a real,
  throwaway PostgreSQL holding a **demonstration network**
  (`apps/api/prisma/seed-demo.ts`): invented devices on addresses
  reserved for documentation, described only by what discovery would
  have observed — the product's own classifier decides the rest. The
  walk-through covers first run, each view, a device, an invitation
  accepted in a second browser, and what the *server* refuses a viewer
  and a read-only program regardless of what the interface shows. Its
  screenshots are the ones in `docs/screenshots/`.

## What this does not do

- The browser tests do not exercise discovery, signing in to a device,
  or a terminal: the demonstration network is data, not machines. A
  network of containers to discover and sign in to is the next step
  (TECH_DEBT D-38).
- No visual regression testing: a screenshot is looked at by a person.
- No light theme. The tokens make one possible; none is designed.
- Security keys (WebAuthn) still have no interface (D-39); the API and
  its tests exist.
- Inner panels that predate the design system (the SAP card, access
  routes, approval cards, the venya, assistant and MCP settings) use the
  tokens but not yet the primitives.

## Alternatives rejected

- **A full component framework** (MUI, Mantine, Chakra): brings its own
  look and a large surface for a product whose interface is a few dozen
  screens. Radix gives the hard part — behaviour — and nothing else.
- **shadcn/ui as generated code**: the same Radix primitives, plus a
  generator and a copy of each component to own. Wrapping the four
  primitives in use is less code than what it would generate.
- **A dynamic route per device** (`/devices/[id]`): this version of
  Next.js makes route parameters asynchronous and wants a Suspense
  boundary around them; the device workspace is state of the shell
  instead. Deep links to a device are a later, separate change.
