import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { fakeApi, reply } from "@/test/api";
import type { InfraEnvironment } from "@/lib/infra-types";
import { ApiClientsPanel } from "./ApiClientsPanel";

const CLIENTS = "/infra/organizations/org1/clients";
const TOKEN = "trace_c2VjcmV0LXRva2VuLXNob3duLW9uY2UtYW5kLW5ldmVyLWFnYWlu";
const ENVIRONMENTS = [
  { id: "env1", name: "Homelab", slug: "homelab", deviceCount: 17, organizationId: "org1" },
  { id: "env2", name: "Workshop", slug: "workshop", deviceCount: 1, organizationId: "org1" },
  { id: "env9", name: "Someone else's", slug: "other", deviceCount: 3, organizationId: "org2" },
] as InfraEnvironment[];
const client = (over: Record<string, unknown> = {}) => ({
  id: "c1", name: "Claude Code on my laptop", tokenPrefix: "trace_c2Vj", environmentIds: ["env1"], capabilities: ["read", "propose"],
  createdAt: "2026-11-29T10:00:00Z", createdBy: "user:1", expiresAt: null, lastUsedAt: null, revokedAt: null, usable: true, ...over,
});

function setup(clients: unknown[] = []) {
  const api = fakeApi({ [`GET ${CLIENTS}`]: clients });
  render(<ApiClientsPanel organizationId="org1" environments={ENVIRONMENTS} />);
  return api;
}

describe("ApiClientsPanel", () => {
  it("lists each program with what it may do and where, and only ever the start of its token", async () => {
    setup([client(), client({ id: "c2", name: "old script", revokedAt: "2026-11-29T11:00:00Z", usable: false })]);
    const row = (await screen.findByText("Claude Code on my laptop")).closest("tr") as HTMLElement;
    expect(within(row).getByText("trace_c2Vj…")).toBeInTheDocument();
    expect(within(row).getByText("Read")).toBeInTheDocument();
    expect(within(row).getByText("Propose")).toBeInTheDocument();
    expect(within(row).getByText("Homelab")).toBeInTheDocument();
    expect(within(row).getByText("Active")).toBeInTheDocument();
    const revoked = screen.getByText("old script").closest("tr") as HTMLElement;
    expect(within(revoked).getByText("Revoked")).toBeInTheDocument();
    expect(within(revoked).queryByRole("button", { name: "Revoke" })).not.toBeInTheDocument();
  });

  it("creates a client with only what was chosen, starting from read-only", async () => {
    const api = setup();
    api.on(`POST ${CLIENTS}`, { ...client(), token: TOKEN });
    await userEvent.click(await screen.findByRole("button", { name: "New client" }));
    const dialog = await screen.findByRole("dialog");
    const create = within(dialog).getByRole("button", { name: "Create client" });
    expect(create).toBeDisabled();
    await userEvent.type(within(dialog).getByLabelText(/^Name/), "Claude Code on my laptop");
    // A name alone is not enough: it has to be told where it may go.
    expect(create).toBeDisabled();
    await userEvent.click(within(dialog).getByLabelText("Homelab"));
    await userEvent.click(create);
    expect(api.sent(`POST ${CLIENTS}`)[0].body).toEqual({ name: "Claude Code on my laptop", environmentIds: ["env1"], capabilities: ["read"], expiresInDays: 90 });
  });

  it("offers only this organization's environments", async () => {
    setup();
    await userEvent.click(await screen.findByRole("button", { name: "New client" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByLabelText("Workshop")).toBeInTheDocument();
    expect(within(dialog).queryByLabelText("Someone else's")).not.toBeInTheDocument();
  });

  it("says, whatever is chosen, that a program never approves, enrolls a credential or accepts an identity", async () => {
    setup();
    await userEvent.click(await screen.findByRole("button", { name: "New client" }));
    expect(await screen.findByText(/a program never approves anything, enrolls a credential, or accepts a host's identity/)).toBeInTheDocument();
  });

  it("shows the token once, and has let go of it once the dialog is closed", async () => {
    const api = setup();
    api.on(`POST ${CLIENTS}`, { ...client(), token: TOKEN });
    await userEvent.click(await screen.findByRole("button", { name: "New client" }));
    const dialog = await screen.findByRole("dialog");
    await userEvent.type(within(dialog).getByLabelText(/^Name/), "x");
    await userEvent.click(within(dialog).getByLabelText("Homelab"));
    api.on(`GET ${CLIENTS}`, [client()]);
    await userEvent.click(within(dialog).getByRole("button", { name: "Create client" }));

    expect(await screen.findByLabelText("API client token")).toHaveValue(TOKEN);
    expect(screen.getByText(/This is the only time TRACE shows it/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "I have copied it" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(document.body.innerHTML).not.toContain(TOKEN);

    // Opening the dialog again starts clean: the token is not waiting there.
    await userEvent.click(screen.getByRole("button", { name: "New client" }));
    expect(await screen.findByRole("button", { name: "Create client" })).toBeInTheDocument();
    expect(document.body.innerHTML).not.toContain(TOKEN);
    // And it went nowhere but to the screen: nothing was sent that contains it.
    expect(api.everythingSent()).not.toContain(TOKEN);
  });

  it("revokes a client and shows the server's reason if that is refused", async () => {
    const api = setup([client()]);
    api.on(`DELETE ${CLIENTS}/c1`, reply(403, { message: "This needs an admin of the organization." }));
    await userEvent.click(await screen.findByRole("button", { name: "Revoke" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("This needs an admin of the organization.");
    api.on(`DELETE ${CLIENTS}/c1`, reply(204));
    api.on(`GET ${CLIENTS}`, [client({ revokedAt: "2026-11-30T00:00:00Z", usable: false })]);
    await userEvent.click(screen.getByRole("button", { name: "Revoke" }));
    expect(await screen.findByText("Revoked")).toBeInTheDocument();
  });
});
