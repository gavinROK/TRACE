import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { StrictMode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fakeApi, reply } from "@/test/api";
import { InviteAccept } from "./InviteAccept";

const push = vi.fn();
const replace = vi.fn();
vi.mock("next/navigation", () => ({ useRouter: () => ({ push, replace }) }));

const TOKEN = "aW52aXRhdGlvbi10b2tlbi1zaG93bi1vbmNl";
const DESCRIBE = "POST /infra/auth/invites/describe";
const ACCEPT = "POST /infra/auth/invites/accept";
const invite = { email: "new@example.test", organization: "Home", role: "MEMBER" };

beforeEach(() => {
  push.mockReset();
  replace.mockReset();
  window.history.replaceState(null, "", `/invite#${TOKEN}`);
});

describe("InviteAccept", () => {
  it("takes the token out of the address bar at once, and sends it only in a request body", async () => {
    const api = fakeApi({ [DESCRIBE]: invite });
    render(<InviteAccept />);
    expect(await screen.findByRole("heading", { name: "Join Home" })).toBeInTheDocument();
    expect(window.location.hash).toBe("");
    expect(window.location.href).not.toContain(TOKEN);
    expect(api.sent(DESCRIBE)[0].body).toEqual({ token: TOKEN });
    expect(api.calls.every((call) => !call.path.includes(TOKEN) && !call.query.toString().includes(TOKEN))).toBe(true);
    expect(document.body.innerHTML).not.toContain(TOKEN);
  });

  it("shows who is being invited to what, and does not let the address be changed", async () => {
    fakeApi({ [DESCRIBE]: invite });
    render(<InviteAccept />);
    expect(await screen.findByText(/You were invited as a member/)).toBeInTheDocument();
    expect(screen.getByLabelText("Email")).toHaveValue("new@example.test");
    expect(screen.getByLabelText("Email")).toHaveAttribute("readonly");
    expect(screen.getByLabelText(/^Password/)).toHaveAttribute("autocomplete", "new-password");
  });

  it("creates the account with the password the person chose, and keeps nothing of the invitation afterwards", async () => {
    const api = fakeApi({ [DESCRIBE]: invite, [ACCEPT]: { email: "new@example.test" } });
    render(<InviteAccept />);
    await userEvent.type(await screen.findByLabelText(/^Password/), "a long phrase nobody else knows");
    await userEvent.click(screen.getByRole("button", { name: "Create my account" }));
    // Replaced, not pushed: going back does not return to a used invitation.
    await waitFor(() => expect(replace).toHaveBeenCalledWith("/"));
    expect(api.sent(ACCEPT)[0].body).toEqual({ token: TOKEN, password: "a long phrase nobody else knows" });
    // The framework may keep this page in memory after leaving it. There must be nothing in it worth finding.
    expect(screen.queryByLabelText(/^Password/)).not.toBeInTheDocument();
    expect(document.querySelectorAll("input")).toHaveLength(0);
    expect(document.body.innerHTML).not.toContain(TOKEN);
  });

  it("shows the server's reason when the password is refused, and stays on the form", async () => {
    fakeApi({ [DESCRIBE]: invite, [ACCEPT]: reply(400, { message: "password must be longer than or equal to 8 characters" }) });
    render(<InviteAccept />);
    await userEvent.type(await screen.findByLabelText(/^Password/), "12345678");
    await userEvent.click(screen.getByRole("button", { name: "Create my account" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("password must be longer");
    expect(replace).not.toHaveBeenCalled();
  });

  it("says an invitation that was used, withdrawn or has expired cannot be used", async () => {
    fakeApi({ [DESCRIBE]: reply(404, { message: "This invitation is not valid. It may have been used, withdrawn, or have expired." }) });
    render(<InviteAccept />);
    expect(await screen.findByRole("heading", { name: "This invitation cannot be used" })).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent("It may have been used, withdrawn, or have expired.");
    expect(screen.queryByLabelText(/^Password/)).not.toBeInTheDocument();
  });

  it("asks the server nothing when the address carries no invitation", async () => {
    window.history.replaceState(null, "", "/invite");
    const api = fakeApi();
    render(<InviteAccept />);
    expect(await screen.findByText(/This address has no invitation in it/)).toBeInTheDocument();
    expect(api.calls).toHaveLength(0);
  });

  it("still works when React runs its effects twice, as it does in development", async () => {
    fakeApi({ [DESCRIBE]: invite });
    render(
      <StrictMode>
        <InviteAccept />
      </StrictMode>,
    );
    expect(await screen.findByRole("heading", { name: "Join Home" })).toBeInTheDocument();
    expect(window.location.hash).toBe("");
  });
});
