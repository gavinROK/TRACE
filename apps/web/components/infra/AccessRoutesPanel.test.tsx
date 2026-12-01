import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { fakeApi, reply } from "@/test/api";
import { AccessRoutesPanel } from "./AccessRoutesPanel";

const ENV = "/infra/environments/env1";
const RECORDED = "AAAAC3NzaC1lZDI1NTE5AAAAIrecordedkeyrecordedkeyrecorded";
const PRESENTED = "AAAAC3NzaC1lZDI1NTE5AAAAIpresentedkeypresentedkeypresented";

const route = (over: Record<string, unknown> = {}) => ({
  id: "rt1",
  deviceId: "d1",
  protocol: "SSH",
  provider: "DIRECT",
  endpoint: "10.0.0.5",
  port: 2222,
  credential: { id: "own", label: "web-1 key", scope: "device" },
  credentialWithheldAt: null,
  credentialAssignedBy: null,
  hostKeyFingerprint: RECORDED,
  hostKeyPinnedAt: "2026-11-29T10:00:00Z",
  hostKeyVerifiedBy: null,
  hostIdentity: "accepted",
  state: "ready",
  lastContactAt: "2026-11-29T12:00:00Z",
  lastContactOk: true,
  lastFailureReason: null,
  lastIdentityMismatchAt: null,
  lastIdentityMismatchFingerprint: null,
  trustExpiresAt: null,
  ...over,
});

const CREDENTIALS = [
  { id: "own", label: "web-1 key", protocol: "SSH", deviceId: "d1" },
  { id: "shared", label: "fleet key", protocol: "SSH", deviceId: null },
  { id: "other", label: "someone else's", protocol: "SSH", deviceId: "d9" },
  { id: "snmp", label: "snmp", protocol: "SNMP_V3", deviceId: null },
];

function setup(routes: unknown[]) {
  const api = fakeApi({
    [`GET ${ENV}/credentials`]: CREDENTIALS,
    [`GET ${ENV}/devices/d1/routes`]: routes,
  });
  for (const action of ["credential", "confirm-host-identity", "forget-host-identity", "trust", "revoke"]) {
    api.on(`POST ${ENV}/devices/d1/routes/rt1/${action}`, { ok: true });
  }
  render(<AccessRoutesPanel environmentId="env1" deviceId="d1" />);
  return api;
}

describe("AccessRoutesPanel", () => {
  it("shows where a route goes, its state, and how its host identity came to be recorded", async () => {
    setup([route()]);
    expect(await screen.findByText("ssh://10.0.0.5:2222")).toBeInTheDocument();
    expect(screen.getByText("Ready")).toBeInTheDocument();
    expect(screen.getByText(/accepted by a person/)).toHaveTextContent("not yet checked against the host");
  });

  it("offers only credentials that belong to this device or the whole environment, for this protocol", async () => {
    setup([route()]);
    const select = await screen.findByLabelText("Credential presented on this route");
    const offered = within(select).getAllByRole("option").map((option) => (option as HTMLOptionElement).value).filter(Boolean);
    expect(offered).toEqual(["own", "shared"]);
  });

  it("assigns the credential a person picks", async () => {
    const api = setup([route()]);
    await userEvent.selectOptions(await screen.findByLabelText("Credential presented on this route"), "shared");
    expect(api.sent(`POST ${ENV}/devices/d1/routes/rt1/credential`)[0].body).toEqual({ credentialId: "shared" });
  });

  it("confirms an identity only from a key read off the host, and shows the server's refusal when it differs", async () => {
    const api = setup([route()]);
    api.on(`POST ${ENV}/devices/d1/routes/rt1/confirm-host-identity`, reply(400, { message: "That is not the identity TRACE recorded for this host — do not confirm it; find out why they differ" }));
    await userEvent.click(await screen.findByRole("button", { name: "Confirm identity…" }));
    const confirm = screen.getByRole("button", { name: "Confirm this identity" });
    expect(confirm).toBeDisabled();
    await userEvent.type(screen.getByLabelText("Host key read from the host itself"), "AAAAC3NzaC1lZDI1NTE5AAAAIsomethingelsesomethingelse");
    await userEvent.click(confirm);
    expect(api.sent(`POST ${ENV}/devices/d1/routes/rt1/confirm-host-identity`)[0].body).toEqual({ fingerprint: "AAAAC3NzaC1lZDI1NTE5AAAAIsomethingelsesomethingelse" });
    expect(await screen.findByRole("alert")).toHaveTextContent("do not confirm it");
  });

  it("forgets a host identity only after a second, deliberate click, and says what that means first", async () => {
    const api = setup([route()]);
    await userEvent.click(await screen.findByRole("button", { name: "Reset identity…" }));
    expect(api.sent(`POST ${ENV}/devices/d1/routes/rt1/forget-host-identity`)).toHaveLength(0);
    expect(screen.getByText(/Nothing will be presented on this route until someone looks at what answers and accepts it/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Yes, the host was replaced" }));
    expect(api.sent(`POST ${ENV}/devices/d1/routes/rt1/forget-host-identity`)).toHaveLength(1);
  });

  it("sets when trust runs out, and revokes the credential on a route", async () => {
    const api = setup([route()]);
    await userEvent.selectOptions(await screen.findByLabelText("When trust in this route expires"), "30");
    expect(api.sent(`POST ${ENV}/devices/d1/routes/rt1/trust`)[0].body).toEqual({ days: 30 });
    await userEvent.click(await screen.findByRole("button", { name: "Revoke" }));
    expect(api.sent(`POST ${ENV}/devices/d1/routes/rt1/revoke`)).toHaveLength(1);
  });

  it("shows a changed host identity as a refusal, with both keys, and never offers to accept it from here", async () => {
    setup([route({ state: "identity-changed", lastContactOk: false, lastIdentityMismatchAt: "2026-11-29T13:00:00Z", lastIdentityMismatchFingerprint: PRESENTED })]);
    const alert = await screen.findByRole("alert");
    expect(screen.getByText("Host identity changed")).toBeInTheDocument();
    expect(alert).toHaveTextContent("answered with a different identity");
    expect(alert).toHaveTextContent("TRACE refused it and presented nothing");
    expect(alert).toHaveTextContent("Recorded:");
    expect(alert).toHaveTextContent("Presented:");
    // Resetting does not record whatever answers next: someone has to look at it and accept it.
    expect(alert).toHaveTextContent("Nothing is presented on this route until someone looks at what answers and accepts it");
    expect(screen.queryByRole("button", { name: /accept/i })).not.toBeInTheDocument();
  });

  it("says nothing is presented on a route whose identity nobody has accepted", async () => {
    setup([route({ state: "needs-identity", hostIdentity: "unknown", hostKeyFingerprint: null, hostKeyPinnedAt: null, lastContactAt: null })]);
    expect(await screen.findByText("Identity not accepted")).toBeInTheDocument();
    expect(screen.getByText(/Nothing is presented on this route until someone looks at what answers and accepts it/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Confirm identity…" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Reset identity…" })).not.toBeInTheDocument();
  });

  it("explains a withheld credential, expired trust and a failing route in words", async () => {
    setup([
      route({ id: "rt1", state: "credential-withheld", credential: null, credentialWithheldAt: "2026-11-29T13:00:00Z" }),
      route({ id: "rt2", endpoint: "10.0.0.6", state: "trust-expired", trustExpiresAt: "2026-11-01T00:00:00Z" }),
      route({ id: "rt3", endpoint: "10.0.0.7", state: "failing", lastContactOk: false, lastFailureReason: "SSH connection failed: connect ECONNREFUSED 10.0.0.7:2222" }),
    ]);
    expect(await screen.findByText("Credential withheld")).toBeInTheDocument();
    expect(screen.getByText(/Choose one below to use the route again/)).toBeInTheDocument();
    expect(screen.getByText("Trust expired")).toBeInTheDocument();
    expect(screen.getByText(/Nothing is presented until you renew it below/)).toBeInTheDocument();
    expect(screen.getByText(/ECONNREFUSED 10\.0\.0\.7:2222/)).toBeInTheDocument();
    expect((screen.getAllByLabelText("Credential presented on this route")[0] as HTMLSelectElement).value).toBe("");
  });

  it("shows a venya route as venya's, with nothing of TRACE's to revoke", async () => {
    setup([route({ protocol: "VENYA_AGENT", provider: "VENYA", endpoint: "exec-1", port: null, hostKeyFingerprint: null, hostIdentity: "unknown", credential: { id: "v", label: "venya session", scope: "environment" } })]);
    expect(await screen.findByText("venya://exec-1")).toBeInTheDocument();
    expect(screen.getByText("Established by venya for its executors.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Revoke" })).not.toBeInTheDocument();
  });

  it("says so when a device has no routes", async () => {
    setup([]);
    expect(await screen.findByText(/No routes yet/)).toBeInTheDocument();
  });
});
