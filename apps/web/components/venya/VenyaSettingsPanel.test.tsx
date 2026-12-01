import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { fakeApi, reply } from "@/test/api";
import { VenyaSettingsPanel } from "./VenyaSettingsPanel";

const VENYA = "/infra/environments/env1/venya";
const ACTIVE = { state: "active", serverUrl: "https://core:8443" };
const EXECUTORS = [
  { id: "web-1", hostname: "web-1", online: true, status: "active", lastHeartbeat: "2026-11-28T00:00:00Z", version: "0.1.0", deviceId: "d1" },
  { id: "db-1", hostname: "db-host", online: false, status: "active", lastHeartbeat: null, version: null, deviceId: null },
];
const SYNC = { discovered: 2, imported: ["web-1"], alreadyPresent: [], enrolled: ["web-1"], notOnline: ["db-1"], skipped: [{ executorId: "old", reason: "revoked" }], conflicts: ["nas"], failed: [{ executorId: "bad", reason: "boom" }], noLongerActive: ["was-here"] };

function setup(routes: Record<string, unknown>) {
  const api = fakeApi(routes);
  const onChanged = vi.fn();
  render(<VenyaSettingsPanel environmentId="env1" onChanged={onChanged} />);
  return { api, onChanged };
}
const text = () => document.body.textContent ?? "";

describe("VenyaSettingsPanel", () => {
  it("connects by adopting the local venya session, sending no token, and shows executors, the sync and secret names only", async () => {
    const { api, onChanged } = setup({ [`GET ${VENYA}/status`]: { state: "not_connected" } });
    api.on(`POST ${VENYA}/connect`, () => {
      api.on(`GET ${VENYA}/status`, { ...ACTIVE, executors: EXECUTORS });
      return { ...ACTIVE, inventory: SYNC };
    });
    api.on(`GET ${VENYA}/secrets`, { secrets: [{ id: 7, key: "web3-ssh", purpose: "ssh_login", username: "admin", executor: "web-1" }] });

    expect(await screen.findByText(/Not connected/)).toBeInTheDocument();
    expect(text()).not.toMatch(/Sync executors|Disconnect/);
    await userEvent.click(screen.getByRole("button", { name: "Connect" }));

    await waitFor(() => expect(text()).toMatch(/web3-ssh/));
    expect(api.sent(`POST ${VENYA}/connect`)[0].body).toEqual({ useLocalCliSession: true });
    expect(text()).toMatch(/db-1 \(db-host\)/);
    expect(text()).toMatch(/never seen · not imported/);
    expect(text()).toMatch(/Last sync: 2 executors found · 1 imported · 1 enrolled · 1 not online\./);
    expect(text()).toMatch(/a non-venya device already uses this name: nas/);
    expect(text()).toMatch(/old \(revoked\)/);
    expect(text()).not.toMatch(/accessToken|Bearer/);
    expect(onChanged).toHaveBeenCalledTimes(1);
  });

  it("syncs, and disconnects only after the person confirms", async () => {
    const { api } = setup({ [`GET ${VENYA}/status`]: { ...ACTIVE, executors: EXECUTORS }, [`GET ${VENYA}/secrets`]: { secrets: [] } });
    api.on(`POST ${VENYA}/sync`, { ...SYNC, imported: [], alreadyPresent: ["web-1"] });
    api.on(`DELETE ${VENYA}/session`, () => {
      api.on(`GET ${VENYA}/status`, { state: "not_connected" });
      return { disconnected: true };
    });
    await userEvent.click(await screen.findByRole("button", { name: "Sync executors" }));
    await waitFor(() => expect(text()).toMatch(/0 imported/));

    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    await userEvent.click(screen.getByRole("button", { name: "Disconnect" }));
    expect(api.sent(`DELETE ${VENYA}/session`)).toHaveLength(0);
    confirm.mockReturnValue(true);
    await userEvent.click(screen.getByRole("button", { name: "Disconnect" }));
    expect(confirm.mock.calls[0][0]).toMatch(/forget the stored session/);
    expect(await screen.findByText(/Not connected/)).toBeInTheDocument();
  });

  it("says a session has expired, offers to reconnect, and does not ask for secrets with a dead session", async () => {
    const { api } = setup({ [`GET ${VENYA}/status`]: { state: "expired", serverUrl: "https://core:8443", detail: "expired" } });
    expect(await screen.findByText(/Session expired/)).toBeInTheDocument();
    expect(text()).toMatch(/venya login/);
    expect(screen.getByRole("button", { name: "Reconnect" })).toBeInTheDocument();
    expect(text()).not.toMatch(/Sync executors/);
    expect(api.sent(`GET ${VENYA}/secrets`)).toHaveLength(0);
  });

  it("says venya is not answering, retries, and tolerates the secrets listing failing", async () => {
    const { api } = setup({ [`GET ${VENYA}/status`]: { state: "unreachable", serverUrl: "https://core:8443", detail: "connect ECONNREFUSED" }, [`GET ${VENYA}/secrets`]: reply(502, { message: "nope" }) });
    expect(await screen.findByText(/not answering/)).toBeInTheDocument();
    expect(text()).toMatch(/ECONNREFUSED/);
    expect(screen.queryByRole("button", { name: "Connect" })).not.toBeInTheDocument();
    api.on(`GET ${VENYA}/status`, { ...ACTIVE, executors: [] });
    await userEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText(/No executors are enrolled/)).toBeInTheDocument();
    expect(text()).not.toMatch(/Secrets venya can inject/);
  });

  it("clears a typed token whether or not connecting worked, and never shows it back", async () => {
    const { api, onChanged } = setup({ [`GET ${VENYA}/status`]: { state: "not_connected" } });
    api.on(`POST ${VENYA}/connect`, reply(400, { message: ["serverUrl must be a string", "accessToken should not be empty"] }));
    await userEvent.click(await screen.findByRole("button", { name: /Enter a server URL and token instead/ }));
    const url = screen.getByPlaceholderText(/^https:\/\/venya/) as HTMLInputElement;
    const token = document.querySelector('input[type="password"]') as HTMLInputElement;
    const ca = screen.getByPlaceholderText(/venya-ca\.crt/) as HTMLInputElement;
    expect(token.autocomplete).toBe("off");
    expect(screen.getByRole("button", { name: "Connect with token" })).toBeDisabled();
    await userEvent.type(url, " https://core:8443 ");
    await userEvent.type(token, "tok-123");
    await userEvent.type(ca, "~/ca.pem");
    await userEvent.click(screen.getByRole("button", { name: "Connect with token" }));

    await waitFor(() => expect(text()).toMatch(/serverUrl must be a string; accessToken should not be empty/));
    expect(api.sent(`POST ${VENYA}/connect`)[0].body).toEqual({ serverUrl: "https://core:8443", accessToken: "tok-123", caCertPath: "~/ca.pem" });
    expect(token.value).toBe("");
    expect(url.value).toBe(" https://core:8443 ");
    expect(document.body.innerHTML).not.toContain("tok-123");
    expect(onChanged).not.toHaveBeenCalled();
  });

  it("shows the reason when the session expires in the middle of a sync, and reads the state again", async () => {
    const { api } = setup({ [`GET ${VENYA}/status`]: { ...ACTIVE, executors: EXECUTORS }, [`GET ${VENYA}/secrets`]: { secrets: [] } });
    api.on(`POST ${VENYA}/sync`, () => {
      api.on(`GET ${VENYA}/status`, { state: "expired", serverUrl: "https://core:8443" });
      return reply(409, { statusCode: 409, code: "VENYA_SESSION_EXPIRED", message: "The venya session has expired" });
    });
    await userEvent.click(await screen.findByRole("button", { name: "Sync executors" }));
    expect(await screen.findByText(/The venya session has expired/)).toBeInTheDocument();
    expect(await screen.findByText(/Session expired/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Reconnect" })).toBeInTheDocument();
  });
});
