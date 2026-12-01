import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { fakeApi, reply } from "@/test/api";
import { ME } from "@/test/render";
import { AuthGate } from "./AuthGate";

const gate = () => render(<AuthGate>{(me) => <p>Signed in as {me.email}</p>}</AuthGate>);
const PASSWORD = "correct horse battery staple";

describe("AuthGate", () => {
  it("shows the application to someone who is signed in", async () => {
    fakeApi({ "GET /infra/auth/status": { needsSetup: false }, "GET /infra/auth/me": ME });
    gate();
    expect(await screen.findByText("Signed in as gavin@example.test")).toBeInTheDocument();
  });

  it("shows nothing of the application to someone who is not", async () => {
    fakeApi({ "GET /infra/auth/status": { needsSetup: false }, "GET /infra/auth/me": reply(401, { message: "Unauthorized" }) });
    gate();
    expect(await screen.findByRole("heading", { name: "Sign in to TRACE" })).toBeInTheDocument();
    expect(screen.queryByText(/Signed in as/)).not.toBeInTheDocument();
    expect(screen.getByLabelText("Password")).toHaveAttribute("type", "password");
    expect(screen.getByLabelText("Password")).toHaveAttribute("autocomplete", "current-password");
  });

  it("signs in with what was typed, in a request body", async () => {
    const api = fakeApi({ "GET /infra/auth/status": { needsSetup: false }, "GET /infra/auth/me": reply(401, { message: "Unauthorized" }) });
    api.on("POST /infra/auth/login", () => {
      api.on("GET /infra/auth/me", ME);
      return { ok: true };
    });
    gate();
    await userEvent.type(await screen.findByLabelText("Email"), "gavin@example.test");
    await userEvent.type(screen.getByLabelText("Password"), PASSWORD);
    await userEvent.click(screen.getByRole("button", { name: "Sign in" }));
    expect(await screen.findByText("Signed in as gavin@example.test")).toBeInTheDocument();
    expect(api.sent("POST /infra/auth/login")[0].body).toEqual({ email: "gavin@example.test", password: PASSWORD });
    expect(api.calls.every((call) => !call.path.includes(PASSWORD) && !call.query.toString().includes("battery"))).toBe(true);
    expect(document.body.innerHTML).not.toContain(PASSWORD);
  });

  it("shows the server's words when sign-in is refused or held back, without adding any of its own", async () => {
    const api = fakeApi({ "GET /infra/auth/status": { needsSetup: false }, "GET /infra/auth/me": reply(401, { message: "Unauthorized" }) });
    api.on("POST /infra/auth/login", reply(401, { message: "That email and password do not match an account." }));
    gate();
    await userEvent.type(await screen.findByLabelText("Email"), "nobody@example.test");
    await userEvent.type(screen.getByLabelText("Password"), PASSWORD);
    await userEvent.click(screen.getByRole("button", { name: "Sign in" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("That email and password do not match an account.");

    api.on("POST /infra/auth/login", reply(429, { message: "Too many attempts. Try again in 1 minute." }));
    await userEvent.click(screen.getByRole("button", { name: "Sign in" }));
    expect(await screen.findByText("Too many attempts. Try again in 1 minute.")).toBeInTheDocument();
  });

  it("offers first-run setup only when the server says there is no account", async () => {
    const api = fakeApi({ "GET /infra/auth/status": { needsSetup: true } });
    api.on("POST /infra/auth/setup", () => {
      api.on("GET /infra/auth/status", { needsSetup: false });
      api.on("GET /infra/auth/me", ME);
      return { ok: true };
    });
    gate();
    expect(await screen.findByRole("heading", { name: "Set up TRACE" })).toBeInTheDocument();
    expect(screen.getByLabelText(/^Password/)).toHaveAttribute("autocomplete", "new-password");
    await userEvent.type(screen.getByLabelText("Email"), "gavin@example.test");
    await userEvent.type(screen.getByLabelText(/^Password/), PASSWORD);
    await userEvent.click(screen.getByRole("button", { name: "Create account" }));
    expect(await screen.findByText("Signed in as gavin@example.test")).toBeInTheDocument();
  });

  it("says the server is not answering, rather than showing a sign-in form that cannot work", async () => {
    const api = fakeApi({ "GET /infra/auth/status": reply(502, { message: "Bad gateway" }) });
    gate();
    expect(await screen.findByText("TRACE's server is not answering")).toBeInTheDocument();
    expect(screen.queryByLabelText("Password")).not.toBeInTheDocument();
    api.on("GET /infra/auth/status", { needsSetup: false });
    api.on("GET /infra/auth/me", ME);
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Signed in as gavin@example.test")).toBeInTheDocument();
  });
});
