# 0010 — Interface by purpose: Attention, Settings by owner, and a plan seam

Status: **accepted** — built in `apps/web/components/shell/` and
`apps/api/src/infra/plan/`.

## Context

Three pressures on the same screen:

1. Pending approvals — the one thing in TRACE that stops an agent's
   action from running — lived at the bottom of Settings.
2. System Autonomous Prompting (ADR 0007) produces a list of devices
   that need something from a person. It had nowhere to be shown except
   one device at a time.
3. Subscriptions are being introduced. Settings was a single page mixing
   the person's account, the environment, integrations, credentials and
   the audit log, with no place for a plan, its limits or its usage.

## Decision

**Attention is a top-level view** with a count in the navigation: the
approvals queue, and every device that is not yet managed with the one
thing it needs, most pressing first. Choosing a device opens it; the
device panel carries the form or button for that step. Nothing that
waits on a decision is a setting.

**Settings is divided by whose the setting is**: Account (yours), Plan &
usage (the installation's), Environment, Integrations and Credentials
(this environment's), Activity (the record). It moves out of the working
navigation to its own place at the foot of the sidebar.

**A plan is a name and a set of limits, served by the API**
(`GET /infra/plan`: edition, plan, limits, usage counted from the
database). There is one plan today — self-hosted, no limits, nothing
metered — and the interface says exactly that. The seam is where a paid
plan attaches: another plan with real limits, plus a source of truth for
which plan an installation or organization is on.

## Consequences

- Self-hosted TRACE loses nothing and is not presented as a trial.
- Nothing is enforced yet, and nothing claims to be. When a plan with
  limits exists, enforcement belongs in the services that create the
  counted things (environments, devices, operators) — never only in the
  interface.
- Plans per organization need organizations: this depends on
  resource-level authorization (D-01), which is still open.
- Which billing provider, which tiers and prices, and whether paid plans
  apply to hosted TRACE, to self-hosted licences, or both, are product
  decisions and are deliberately not made here.

## Verification

Unit test for the plan service; the three views in a simulated browser
(jsdom): Attention lists approvals and devices and opens a chosen one,
Settings sections switch and the plan shows what the server returned,
approvals no longer load under Settings, the sidebar counts what is
waiting. Typecheck and lint on the Mac. Not yet looked at by a person in
a real browser.
