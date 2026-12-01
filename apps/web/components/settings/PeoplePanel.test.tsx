import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { fakeApi, reply } from "@/test/api";
import { ME } from "@/test/render";
import type { InfraEnvironment } from "@/lib/infra-types";
import { PeoplePanel } from "./PeoplePanel";

const ORG = "/infra/organizations/org1";
const TOKEN = "aW52aXRhdGlvbi10b2tlbi1zaG93bi1vbmNl";
const ENVIRONMENTS = [{ id: "env1", name: "Homelab", slug: "homelab", deviceCount: 17, organizationId: "org1" }] as InfraEnvironment[];
const MEMBERS = [
  { userId: "1", email: "gavin@example.test", role: "OWNER", since: "2026-11-01T00:00:00Z", environments: [{ environmentId: "env1", name: "Homelab", role: "ADMIN", implied: true }] },
  { userId: "2", email: "sam@example.test", role: "MEMBER", since: "2026-11-20T00:00:00Z", environments: [{ environmentId: "env1", name: "Homelab", role: "VIEWER", implied: false }] },
];

function setup() {
  const api = fakeApi({ [`GET ${ORG}/members`]: MEMBERS, [`GET ${ORG}/invites`]: [] });
  render(<PeoplePanel organizationId="org1" environments={ENVIRONMENTS} me={ME} />);
  return api;
}

describe("PeoplePanel", () => {
  it("shows who is in the organization and what each may do in each environment", async () => {
    setup();
    const owner = (await screen.findByText("gavin@example.test")).closest("tr") as HTMLElement;
    expect(within(owner).getByText("Owner")).toBeInTheDocument();
    expect(owner).toHaveTextContent("Admin (as owner)");
    expect(screen.getByLabelText("sam@example.test in Homelab")).toHaveValue("VIEWER");
  });

  it("changes what a member may do in an environment, and takes access away", async () => {
    const api = setup();
    api.on("PUT /infra/environments/env1/access/2", { ok: true });
    api.on("DELETE /infra/environments/env1/access/2", reply(204));
    await userEvent.selectOptions(await screen.findByLabelText("sam@example.test in Homelab"), "OPERATOR");
    expect(api.sent("PUT /infra/environments/env1/access/2")[0].body).toEqual({ role: "OPERATOR" });
    await userEvent.selectOptions(await screen.findByLabelText("sam@example.test in Homelab"), "NONE");
    await waitFor(() => expect(api.sent("DELETE /infra/environments/env1/access/2")).toHaveLength(1));
  });

  it("invites a member with no access unless some is given", async () => {
    const api = setup();
    api.on(`POST ${ORG}/invites`, { added: false, inviteId: "i1", token: TOKEN, expiresAt: "2026-12-07T00:00:00Z" });
    await userEvent.click(await screen.findByRole("button", { name: "Invite someone" }));
    const dialog = await screen.findByRole("dialog");
    await userEvent.type(within(dialog).getByLabelText("Email"), "new@example.test");
    await userEvent.click(within(dialog).getByRole("button", { name: "Create invitation" }));
    await screen.findByLabelText("Invitation link");
    expect(api.sent(`POST ${ORG}/invites`)[0].body).toEqual({ email: "new@example.test", role: "MEMBER", grants: [] });
  });

  it("puts the invitation's token after a # in the link, where a browser keeps it to itself", async () => {
    const api = setup();
    api.on(`POST ${ORG}/invites`, { added: false, inviteId: "i1", token: TOKEN, expiresAt: "2026-12-07T00:00:00Z" });
    await userEvent.click(await screen.findByRole("button", { name: "Invite someone" }));
    const dialog = await screen.findByRole("dialog");
    await userEvent.type(within(dialog).getByLabelText("Email"), "new@example.test");
    await userEvent.selectOptions(within(dialog).getByLabelText("Homelab"), "VIEWER");
    await userEvent.click(within(dialog).getByRole("button", { name: "Create invitation" }));

    const link = new URL((await screen.findByLabelText<HTMLInputElement>("Invitation link")).value);
    expect(link.pathname).toBe("/invite");
    expect(link.hash).toBe(`#${TOKEN}`);
    expect(link.search).toBe("");
    expect(api.sent(`POST ${ORG}/invites`)[0].body).toEqual({ email: "new@example.test", role: "MEMBER", grants: [{ environmentId: "env1", role: "VIEWER" }] });
    expect(screen.getByText(/TRACE does not send mail/)).toBeInTheDocument();
    expect(screen.getByText(/This link is shown only now/)).toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "Done" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(document.body.innerHTML).not.toContain(TOKEN);
  });

  it("shows the server's reason when an invitation is refused", async () => {
    const api = setup();
    api.on(`POST ${ORG}/invites`, reply(403, { message: "Only an owner can invite an owner." }));
    await userEvent.click(await screen.findByRole("button", { name: "Invite someone" }));
    const dialog = await screen.findByRole("dialog");
    await userEvent.type(within(dialog).getByLabelText("Email"), "new@example.test");
    await userEvent.click(within(dialog).getByRole("button", { name: "Create invitation" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("Only an owner can invite an owner.");
  });

  it("lists invitations nobody has accepted, and withdraws one", async () => {
    const api = fakeApi({
      [`GET ${ORG}/members`]: MEMBERS,
      [`GET ${ORG}/invites`]: [{ id: "i1", email: "new@example.test", role: "MEMBER", expiresAt: "2026-12-07T00:00:00Z", createdAt: "2026-11-30T00:00:00Z", createdBy: "user:1" }],
      [`DELETE ${ORG}/invites/i1`]: reply(204),
    });
    render(<PeoplePanel organizationId="org1" environments={ENVIRONMENTS} me={ME} />);
    expect(await screen.findByText("new@example.test")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Withdraw" }));
    await waitFor(() => expect(api.sent(`DELETE ${ORG}/invites/i1`)).toHaveLength(1));
  });
});
