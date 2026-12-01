import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { fakeApi, reply } from "@/test/api";
import type { InfraEnvironment } from "@/lib/infra-types";
import { McpSettingsPanel } from "./McpSettingsPanel";

const ORG = "/infra/organizations/org1";
const CODE = "tsc_" + "s".repeat(43);
const ENVIRONMENTS = [
  { id: "env1", name: "Homelab", slug: "homelab", deviceCount: 9, organizationId: "org1" },
  { id: "env2", name: "Workshop", slug: "workshop", deviceCount: 1, organizationId: "org1" },
] as InfraEnvironment[];

const status = (over: Record<string, unknown> = {}) => ({
  serviceTokenConfigured: false,
  readOnly: false,
  publicApiUrl: "https://trace.home.arpa:8443/trace-api",
  server: { version: "0.11.0" },
  bridge: { version: "0.11.0", sha256: "ab".repeat(32), bytes: 800000, minimumNode: 18, minimumSupported: "0.11.0" },
  commands: {
    publicTls: `sh -c 'curl -fsS -o "$d/install.sh" "$1/infra/mcp/install.sh"; sh "$d/install.sh" --url "$1" --code "$2" --client "$3"' trace '{URL}' '{CODE}' '{CLIENT}'`,
    localCa: `sh -c 'curl --cacert "$d/ca.crt" ...' trace '{CA}' '{URL}' '{CODE}' '{CLIENT}'`,
  },
  setupCodeTtlSeconds: 900,
  ...over,
});
const connection = (over: Record<string, unknown> = {}) => ({
  id: "c1", name: "Claude Desktop", kind: "mcp", clientType: "claude-desktop", environmentIds: ["env1"], capabilities: ["read"], createdAt: "2026-11-30T17:00:00Z", createdBy: "user:1",
  expiresAt: null, lifetimeDays: 90, connectedAt: null, lastSeenAt: null, lastSeenVersion: null, lastUsedAt: null, revokedAt: null, setupCodeExpiresAt: "2026-11-30T17:15:00Z", state: "waiting", ...over,
});

function setup({ administers = true, connections = [] as unknown[], statusOver = {} } = {}) {
  const api = fakeApi({ "GET /infra/mcp/status": status(statusOver), [`GET ${ORG}/mcp-connections`]: connections });
  render(<McpSettingsPanel organizationId="org1" administers={administers} environments={ENVIRONMENTS} environment={ENVIRONMENTS[0]} pollMs={15} />);
  return api;
}
const commandShown = async () => (await screen.findByLabelText("Command to run")).textContent ?? "";

describe("McpSettingsPanel", () => {
  it("walks from a choice to one command: read-only, this environment, and an address taken from the deployment", async () => {
    const api = setup();
    api.on(`POST ${ORG}/mcp-connections`, { connection: connection(), setupCode: CODE, setupCodeExpiresAt: "2026-11-30T17:15:00Z" });
    await userEvent.click(await screen.findByRole("button", { name: "Connect a client" }));
    const dialog = await screen.findByRole("dialog");
    // The defaults are the careful ones: nothing has to be found or typed.
    expect(within(dialog).getByRole("radio", { name: /Claude Desktop/ })).toBeChecked();
    expect(within(dialog).getByRole("radio", { name: /Read only/ })).toBeChecked();
    expect(within(dialog).getByLabelText("Homelab")).toBeChecked();
    expect(within(dialog).getByLabelText("Workshop")).not.toBeChecked();
    await userEvent.click(within(dialog).getByRole("button", { name: "Continue" }));

    expect(api.sent(`POST ${ORG}/mcp-connections`)[0].body).toEqual({ name: "Claude Desktop", clientType: "claude-desktop", environmentIds: ["env1"], capabilities: ["read"] });
    const command = await commandShown();
    expect(command).toContain(`trace 'https://trace.home.arpa:8443/trace-api' '${CODE}' 'claude-desktop'`);
    // No address is assumed, and verification is never switched off.
    expect(command).not.toMatch(/localhost|:4000/);
    expect(command).not.toMatch(/(^|\s)(-k|--insecure)(\s|$)/);
    expect(screen.getByText(/It works once, for 15 minutes/)).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("Waiting for it to connect");
  });

  it("uses the address this page itself is using when the deployment does not state one", async () => {
    const api = setup({ statusOver: { publicApiUrl: null } });
    api.on(`POST ${ORG}/mcp-connections`, { connection: connection(), setupCode: CODE, setupCodeExpiresAt: "2026-11-30T17:15:00Z" });
    await userEvent.click(await screen.findByRole("button", { name: "Connect a client" }));
    await userEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Continue" }));
    // In this test the page talks to an API run from source; behind the front end it would be the page's own origin.
    expect(await commandShown()).toContain("'http://localhost:4000'");
  });

  it("offers no command when the installation signs its own certificate and that certificate cannot be read", async () => {
    // A command without the certificate would only work on a computer that already trusts the authority some other way.
    const api = setup({ statusOver: { ownAuthority: true } });
    api.on(`POST ${ORG}/mcp-connections`, { connection: connection(), setupCode: CODE, setupCodeExpiresAt: "2026-11-30T17:15:00Z" });
    await userEvent.click(await screen.findByRole("button", { name: "Connect a client" }));
    await userEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Continue" }));
    expect(await screen.findByText("This installation's certificate could not be read")).toBeInTheDocument();
    expect(screen.getByText(/deploy\/trace up/)).toBeInTheDocument();
    expect(screen.queryByLabelText("Command to run")).not.toBeInTheDocument();
  });

  it("asks for more access only when it is chosen, and says what proposing means", async () => {
    const api = setup();
    api.on(`POST ${ORG}/mcp-connections`, { connection: connection({ clientType: "claude-code", capabilities: ["read", "history", "probe", "propose"] }), setupCode: CODE, setupCodeExpiresAt: "x" });
    await userEvent.click(await screen.findByRole("button", { name: "Connect a client" }));
    const dialog = await screen.findByRole("dialog");
    await userEvent.click(within(dialog).getByRole("radio", { name: /Claude Code/ }));
    await userEvent.click(within(dialog).getByRole("radio", { name: /Read, check and propose/ }));
    expect(within(dialog).getByText(/Nothing it proposes runs until a person approves it in TRACE/)).toBeInTheDocument();
    expect(within(dialog).getByText(/a program never approves anything, enrolls a credential, or accepts a host's identity/)).toBeInTheDocument();
    await userEvent.type(within(dialog).getByLabelText(/^Name/), "Laptop");
    await userEvent.click(within(dialog).getByRole("button", { name: "Continue" }));
    expect(api.sent(`POST ${ORG}/mcp-connections`)[0].body).toEqual({ name: "Laptop", clientType: "claude-code", environmentIds: ["env1"], capabilities: ["read", "history", "probe", "propose"] });
    expect(await commandShown()).toContain("'claude-code'");
  });

  it("says when the other end has actually connected, and keeps nothing of the setup code afterwards", async () => {
    const api = setup();
    api.on(`POST ${ORG}/mcp-connections`, { connection: connection(), setupCode: CODE, setupCodeExpiresAt: "2026-11-30T17:15:00Z" });
    await userEvent.click(await screen.findByRole("button", { name: "Connect a client" }));
    await userEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Continue" }));
    await commandShown();
    // The program on the other computer exchanges the code and signs in: the connection now shows as connected.
    api.on(`GET ${ORG}/mcp-connections`, [connection({ state: "connected", setupCodeExpiresAt: null, connectedAt: "2026-11-30T17:01:00Z", lastSeenAt: "2026-11-30T17:01:00Z", lastSeenVersion: "0.11.0" })]);
    expect(await screen.findByText("Claude Desktop is connected")).toBeInTheDocument();
    expect(screen.getByText(/Quit and reopen Claude Desktop/)).toBeInTheDocument();
    expect(document.body.innerHTML).not.toContain(CODE);
    await userEvent.click(screen.getByRole("button", { name: "Done" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(document.body.innerHTML).not.toContain(CODE);
    // Nothing that looks like a token was ever on the page, or sent anywhere.
    expect(document.body.innerHTML).not.toMatch(/trace_[A-Za-z0-9_-]{20,}/);
    expect(api.everythingSent()).not.toMatch(/trace_[A-Za-z0-9_-]{20,}/);
  });

  it("lists connections with what each may do, where, and how it stands", async () => {
    setup({
      connections: [
        connection({ id: "a", name: "Laptop", state: "connected", setupCodeExpiresAt: null, lastSeenAt: new Date().toISOString(), lastSeenVersion: "0.10.0", expiresAt: "2027-02-28T00:00:00Z" }),
        connection({ id: "b", name: "Agent", clientType: "claude-code", capabilities: ["read", "history", "probe", "propose"], environmentIds: ["env1", "env2"], state: "revoked", setupCodeExpiresAt: null }),
        connection({ id: "c", name: "Abandoned", state: "never-connected", setupCodeExpiresAt: null }),
      ],
    });
    const laptop = (await screen.findByText("Laptop")).closest("tr") as HTMLElement;
    expect(within(laptop).getByText("Read only")).toBeInTheDocument();
    expect(within(laptop).getByText("Connected")).toBeInTheDocument();
    expect(laptop).toHaveTextContent("older program (0.10.0) — connect again to update");
    const agent = screen.getByText("Agent").closest("tr") as HTMLElement;
    expect(within(agent).getByText("Read, check, propose")).toBeInTheDocument();
    expect(agent).toHaveTextContent("Homelab, Workshop");
    expect(within(agent).getByText("Revoked")).toBeInTheDocument();
    // A revoked connection cannot be connected again or revoked twice: all that is left is to delete it.
    expect(within(agent).getAllByRole("button").map((button) => button.textContent)).toEqual(["Delete"]);
    expect(within(screen.getByText("Abandoned").closest("tr") as HTMLElement).getByText("Never connected")).toBeInTheDocument();
  });

  it("revokes a connection, and connects one again with a new command", async () => {
    const api = setup({ connections: [connection({ id: "a", name: "Laptop", state: "connected", setupCodeExpiresAt: null })] });
    // Asking for a new code leaves the connection working as it was, with a code outstanding until it is used.
    api.on(`POST ${ORG}/mcp-connections/a/setup-code`, () => {
      api.on(`GET ${ORG}/mcp-connections`, [connection({ id: "a", name: "Laptop", state: "connected", setupCodeExpiresAt: "2026-11-30T17:15:00Z" })]);
      return { connection: connection({ id: "a", name: "Laptop" }), setupCode: CODE, setupCodeExpiresAt: "x" };
    });
    api.on(`DELETE ${ORG}/clients/a`, reply(204));
    await userEvent.click(await screen.findByRole("button", { name: "Connect again" }));
    expect(await commandShown()).toContain(CODE);
    await userEvent.click(screen.getByRole("button", { name: "Finish later" }));
    await userEvent.click(await screen.findByRole("button", { name: "Revoke" }));
    await waitFor(() => expect(api.sent(`DELETE ${ORG}/clients/a`)).toHaveLength(1));
  });

  it("deletes a connection that is no longer in use; one that still works can only be revoked", async () => {
    const api = setup({
      connections: [
        connection({ id: "live", name: "In use", state: "connected", setupCodeExpiresAt: null }),
        connection({ id: "old", name: "Old laptop", state: "revoked", revokedAt: "2026-11-30T18:00:00Z" }),
        connection({ id: "never", name: "Abandoned", state: "never-connected", setupCodeExpiresAt: "2026-11-30T17:15:00Z" }),
      ],
    });
    api.on(`DELETE ${ORG}/mcp-connections/old`, reply(204));
    const row = async (name: string) => within((await screen.findByText(name)).closest("tr") as HTMLElement);
    // Deleting never takes access away: a working connection offers Revoke, and no Delete.
    expect((await row("In use")).getByRole("button", { name: "Revoke" })).toBeInTheDocument();
    expect((await row("In use")).queryByRole("button", { name: "Delete" })).not.toBeInTheDocument();
    // One that was never connected has nothing to revoke: it can be connected, or deleted.
    expect((await row("Abandoned")).queryByRole("button", { name: "Revoke" })).not.toBeInTheDocument();
    expect((await row("Abandoned")).getByRole("button", { name: "Delete" })).toBeInTheDocument();
    await userEvent.click((await row("Old laptop")).getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(api.sent(`DELETE ${ORG}/mcp-connections/old`)).toHaveLength(1));
  });

  it("tells someone who does not administer the organization who does this, and asks the server for nothing they may not see", async () => {
    const api = setup({ administers: false });
    expect(await screen.findByText(/done by someone who administers the organization/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Connect a client" })).not.toBeInTheDocument();
    expect(api.sent(`GET ${ORG}/mcp-connections`)).toHaveLength(0);
  });

  it("says a shared service token is still in use, and how to switch it off", async () => {
    setup({ statusOver: { serviceTokenConfigured: true, readOnly: true } });
    const banner = (await screen.findByText("A shared service token is also in use")).closest('[role="alert"]') as HTMLElement;
    expect(banner).toHaveTextContent("belongs to nobody");
    expect(banner).toHaveTextContent("TRACE_MCP_SHARED_TOKEN=off");
  });

  it("does not offer to connect anything when the server has no connection program to hand out", async () => {
    setup({ statusOver: { bridge: null } });
    expect(await screen.findByText("This server has nothing to hand to a client yet")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Connect a client" })).toBeDisabled();
  });

  it("shows the server's reason when a connection is refused", async () => {
    const api = setup();
    api.on(`POST ${ORG}/mcp-connections`, reply(400, { message: "Every environment must belong to this organization." }));
    await userEvent.click(await screen.findByRole("button", { name: "Connect a client" }));
    const dialog = await screen.findByRole("dialog");
    await userEvent.click(within(dialog).getByRole("button", { name: "Continue" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("Every environment must belong to this organization.");
  });
});
