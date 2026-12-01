import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { fakeApi, reply } from "@/test/api";
import { SapCard } from "./SapCard";

const DEVICE = "/infra/environments/env1/devices/d1";
const KEY = "AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl";
const SECRET = "hunter2-very-secret";

const methods = [
  {
    id: "private-key",
    label: "Private key",
    fields: [
      { name: "username", label: "Username", kind: "text", required: true, maxLength: 256 },
      { name: "privateKey", label: "Private key", kind: "secret-multiline", required: true, maxLength: 16384 },
      { name: "passphrase", label: "Key passphrase", kind: "secret", required: false, maxLength: 1024 },
    ],
  },
  {
    id: "password",
    label: "Password",
    note: "A key is better",
    fields: [
      { name: "username", label: "Username", kind: "text", required: true, maxLength: 256 },
      { name: "password", label: "Password", kind: "secret", required: true, maxLength: 1024 },
    ],
  },
];
const base = { deviceId: "d1", deviceName: "web-1", identification: { likely: "Machine that accepts SSH", basis: "inferred", evidence: ["Answers on port 22"] }, notes: [] };
const needsCredential = (over: Record<string, unknown> = {}) => ({
  ...base,
  stage: "enrollment",
  status: "needs-input",
  summary: "TRACE can see web-1 at 10.0.0.5:22 but has nothing to sign in with over SSH.",
  prompt: { kind: "credential", reason: "x", protocol: "SSH", protocolLabel: "SSH", routeId: "rt1", endpoint: "10.0.0.5:22", methods, reuse: [], hostIdentity: { kind: "ssh-host-key", recorded: null, mustBeSeenFirst: true }, ...over },
});
const managed = { ...base, stage: "managed", status: "ready", summary: "TRACE manages web-1 over SSH (10.0.0.5:22).", notes: ["The identity of 10.0.0.5:22 was accepted by a person and has not been checked against the host itself."] };
const seen = { kind: "ssh-host-key", endpoint: "10.0.0.5:22", presented: KEY, keyType: "ssh-ed25519", sha256: "SHA256:abcDEF123", recorded: null, matchesRecorded: null };

function setup(step: unknown, props: Partial<Parameters<typeof SapCard>[0]> = {}) {
  const api = fakeApi({ [`GET ${DEVICE}/next-step`]: step });
  render(<SapCard environmentId="env1" deviceId="d1" {...props} />);
  return api;
}
const field = (name: string) => document.querySelector(`#sap-field-${name}`) as HTMLInputElement;

describe("SapCard", () => {
  it("asks for one click when looking at the device is all that is needed", async () => {
    const api = setup({ ...base, stage: "capabilities", status: "needs-action", summary: "TRACE has not looked at how web-1 can be managed.", action: { id: "probe", label: "Look at this device" } });
    // What the device needs next changes once it has been looked at; the card reads it again afterwards.
    api.on(`POST ${DEVICE}/next-step/probe`, () => {
      api.on(`GET ${DEVICE}/next-step`, needsCredential());
      return needsCredential();
    });
    expect(await screen.findByText("One click")).toBeInTheDocument();
    expect(screen.getByText(/inferred — not confirmed/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Look at this device" }));
    expect(api.sent(`POST ${DEVICE}/next-step/probe`)).toHaveLength(1);
    expect(await screen.findByText(/has never identified the host at 10\.0\.0\.5:22/)).toBeInTheDocument();
  });

  it("offers no credential form until the person has seen who answers", async () => {
    const api = setup(needsCredential());
    api.on(`POST ${DEVICE}/next-step/identity`, seen);
    await screen.findByText(/has never identified the host at 10\.0\.0\.5:22/);
    expect(document.querySelector("form")).toBeNull();
    expect(document.querySelector('input[type="password"]')).toBeNull();

    await userEvent.click(screen.getByRole("button", { name: "Show who answers at 10.0.0.5:22" }));
    expect(api.sent(`POST ${DEVICE}/next-step/identity`)[0].body).toEqual({ protocol: "SSH" });
    expect(await screen.findByText(/SHA256:abcDEF123/)).toBeInTheDocument();
    expect(screen.getByText(/ssh-ed25519/)).toBeInTheDocument();
    expect(document.querySelector("form")).not.toBeNull();
  });

  it("masks secrets, keeps the browser's saved passwords out, and drops what was typed when the method changes", async () => {
    const api = setup(needsCredential());
    api.on(`POST ${DEVICE}/next-step/identity`, seen);
    await userEvent.click(await screen.findByRole("button", { name: "Show who answers at 10.0.0.5:22" }));
    await userEvent.click(await screen.findByRole("radio", { name: /Password/ }));

    expect(field("password").type).toBe("password");
    expect(field("password").autocomplete).toBe("new-password");
    const store = screen.getByRole("button", { name: "Store and check" });
    expect(store).toBeDisabled();
    await userEvent.type(field("username"), "root");
    await userEvent.type(field("password"), SECRET);
    expect(store).toBeEnabled();

    await userEvent.click(screen.getByRole("radio", { name: /Private key/ }));
    expect(field("username").value).toBe("");
    await userEvent.click(screen.getByRole("radio", { name: /Password/ }));
    expect(field("password").value).toBe("");
  });

  it("sends an answer together with the identity that was shown, and leaves nothing typed on the page when it is refused", async () => {
    const api = setup(needsCredential());
    api.on(`POST ${DEVICE}/next-step/identity`, seen);
    api.on(`POST ${DEVICE}/next-step/answer`, {
      attempt: { ok: false, kind: "authentication", reason: "All configured authentication methods failed" },
      step: needsCredential({ hostIdentity: { kind: "ssh-host-key", recorded: KEY, mustBeSeenFirst: false } }),
    });
    await userEvent.click(await screen.findByRole("button", { name: "Show who answers at 10.0.0.5:22" }));
    await userEvent.click(await screen.findByRole("radio", { name: /Password/ }));
    await userEvent.type(field("username"), "root");
    await userEvent.type(field("password"), SECRET);
    await userEvent.click(screen.getByRole("button", { name: "Store and check" }));

    expect(await screen.findByText(/refused that credential\. It was not kept/)).toBeInTheDocument();
    expect(api.sent(`POST ${DEVICE}/next-step/answer`)[0].body).toEqual({ protocol: "SSH", method: "password", values: { username: "root", password: SECRET }, hostIdentity: KEY });
    // The secret went to exactly one place, in a request body — never into an address.
    expect(api.calls.filter((call) => JSON.stringify(call.body ?? "").includes(SECRET))).toHaveLength(1);
    expect(api.calls.every((call) => !call.path.includes(SECRET) && !call.query.toString().includes(SECRET))).toBe(true);
    expect(document.body.innerHTML).not.toContain(SECRET);
    expect(field("password")?.value ?? "").toBe("");
  });

  it("says so when the answer was accepted, and takes the form away", async () => {
    const api = setup(needsCredential({ hostIdentity: { kind: "ssh-host-key", recorded: KEY, mustBeSeenFirst: false } }));
    api.on(`POST ${DEVICE}/next-step/answer`, () => {
      api.on(`GET ${DEVICE}/next-step`, managed);
      return { attempt: { ok: true }, step: managed };
    });
    await userEvent.click(await screen.findByRole("radio", { name: /Private key/ }));
    await userEvent.type(field("username"), "root");
    await userEvent.type(field("privateKey"), "-----BEGIN KEY-----{enter}abc{enter}-----END KEY-----");
    await userEvent.click(screen.getByRole("button", { name: "Store and check" }));

    expect(await screen.findByRole("status")).toHaveTextContent("Signed in. TRACE can manage this device now.");
    expect(api.sent(`POST ${DEVICE}/next-step/answer`)[0].body).toEqual({
      protocol: "SSH",
      method: "private-key",
      values: { username: "root", privateKey: "-----BEGIN KEY-----\nabc\n-----END KEY-----" },
      hostIdentity: KEY,
    });
    expect(screen.getByText(/has not been checked against the host itself/)).toBeInTheDocument();
    expect(document.querySelector("form")).toBeNull();
    expect(document.body.innerHTML).not.toContain("BEGIN KEY");
  });

  it("takes the form away when the host that answers is not the one on record", async () => {
    const api = setup(needsCredential({ hostIdentity: { kind: "ssh-host-key", recorded: "OTHER", mustBeSeenFirst: false } }));
    api.on(`POST ${DEVICE}/next-step/identity`, { ...seen, recorded: "OTHER", matchesRecorded: false });
    await userEvent.click(await screen.findByRole("button", { name: "Check who answers now" }));
    expect(await screen.findByText(/not the identity TRACE has on record/)).toBeInTheDocument();
    expect(document.querySelector("form")).toBeNull();
    expect(api.sent(`POST ${DEVICE}/next-step/answer`)).toHaveLength(0);
  });

  it("assigns a stored credential in place of typing one, and keeps the server's refusal on screen", async () => {
    const api = setup(needsCredential({ reuse: [{ credentialId: "shared", label: "fleet key", scope: "environment" }], hostIdentity: undefined }));
    api.on(`POST ${DEVICE}/routes/rt1/credential`, reply(409, { message: "TRACE is not asking for a SSH credential for web-1 right now." }));
    await userEvent.click(await screen.findByRole("button", { name: /fleet key/ }));
    expect(api.sent(`POST ${DEVICE}/routes/rt1/credential`)[0].body).toEqual({ credentialId: "shared" });
    expect(await screen.findByText(/is not asking for a SSH credential/)).toBeInTheDocument();
  });

  it("sends a person to compare identities when a host changed, and offers nothing to accept", async () => {
    const onOpenRoutes = vi.fn();
    const api = setup(
      { ...base, stage: "identity", status: "blocked", summary: "10.0.0.5:22 answered with a different identity. TRACE refused it and presented nothing.", action: { id: "open-route", label: "Compare the identities", routeId: "rt1" } },
      { onOpenRoutes },
    );
    expect(await screen.findByText("Blocked")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /accept|trust/i })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Compare the identities" }));
    expect(onOpenRoutes).toHaveBeenCalledTimes(1);
    expect(api.calls.filter((call) => call.method !== "GET")).toHaveLength(0);
  });

  it("lets a person say which protocol to use when nothing answered", async () => {
    const api = setup({
      ...base,
      stage: "capabilities",
      status: "needs-input",
      summary: "Nothing answered.",
      action: { id: "probe", label: "Look again" },
      prompt: { kind: "protocol", reason: "x", protocols: [{ protocol: "SSH", label: "SSH", detected: false }, { protocol: "SNMP_V3", label: "SNMPv3", detected: false }] },
    });
    api.on(`POST ${DEVICE}/next-step/protocol`, needsCredential({ protocol: "SNMP_V3", hostIdentity: undefined }));
    await userEvent.click(await screen.findByRole("button", { name: /SNMPv3/ }));
    await waitFor(() => expect(api.sent(`POST ${DEVICE}/next-step/protocol`)[0]?.body).toEqual({ protocol: "SNMP_V3" }));
  });
});
