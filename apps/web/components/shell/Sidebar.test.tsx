import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { renderAs } from "@/test/render";
import type { InfraEnvironment } from "@/lib/infra-types";
import { Sidebar } from "./Sidebar";

const HOME = { id: "env1", name: "Homelab", slug: "homelab", deviceCount: 17, organizationId: "org1" } as InfraEnvironment;
const LAB = { id: "env2", name: "Workshop", slug: "workshop", deviceCount: 1, organizationId: "org1" } as InfraEnvironment;

function sidebar(over: Partial<Parameters<typeof Sidebar>[0]> = {}) {
  const handlers = { onSelectView: vi.fn(), onSelectEnvironment: vi.fn(), onNewEnvironment: vi.fn(), onToggleTerminal: vi.fn(), onToggleAssistant: vi.fn(), onLogout: vi.fn() };
  const ui = <Sidebar activeView="overview" environment={HOME} environments={[HOME, LAB]} terminalOpen={false} assistantOpen={false} {...handlers} {...over} />;
  return { ui, handlers };
}
const labels = (list: HTMLElement) => within(list).getAllByRole("button").map((button) => button.textContent?.trim());

describe("Sidebar", () => {
  it("puts the work first — and nothing that does not exist", async () => {
    const { ui } = sidebar();
    renderAs(ui);
    const [work, tools] = screen.getAllByRole("list");
    expect(labels(work)).toEqual(["Overview", "Attention", "Infrastructure", "Topology", "Activity"]);
    await waitFor(() => expect(labels(tools)).toEqual(["Terminal", "Assistant", "Settings"]));
    expect(screen.getByRole("button", { name: "Overview" })).toHaveAttribute("aria-current", "page");
  });

  it("counts what is waiting on a person, and says nothing when nothing is", async () => {
    const { ui } = sidebar({ attentionCount: 3 });
    const { rerender } = renderAs(ui);
    expect(screen.getByLabelText("3 waiting")).toHaveTextContent("3");
    rerender(sidebar({ attentionCount: 0 }).ui);
    expect(screen.queryByLabelText(/waiting/)).not.toBeInTheDocument();
  });

  it("does not offer the terminal to someone who may not run commands", async () => {
    const { ui } = sidebar();
    renderAs(ui, { role: "VIEWER" });
    await screen.findByText(/Viewer · 17 devices/);
    expect(screen.queryByRole("button", { name: "Terminal" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Assistant" })).toBeInTheDocument();
  });

  it("offers the terminal to an operator", async () => {
    const { ui, handlers } = sidebar();
    renderAs(ui, { role: "OPERATOR" });
    await userEvent.click(await screen.findByRole("button", { name: "Terminal" }));
    expect(handlers.onToggleTerminal).toHaveBeenCalledTimes(1);
  });

  it("switches environment from the menu, and lets only an organization admin make a new one", async () => {
    const { ui, handlers } = sidebar();
    renderAs(ui, { organizationRole: "ADMIN" });
    await userEvent.click(screen.getByRole("button", { name: /Environment: Homelab/ }));
    await userEvent.click(await screen.findByRole("menuitem", { name: "Workshop" }));
    expect(handlers.onSelectEnvironment).toHaveBeenCalledWith("env2");
    await userEvent.click(screen.getByRole("button", { name: /Environment: Homelab/ }));
    await userEvent.click(await screen.findByRole("menuitem", { name: "New environment…" }));
    expect(handlers.onNewEnvironment).toHaveBeenCalledTimes(1);
  });

  it("does not offer a new environment to an ordinary member", async () => {
    const { ui } = sidebar();
    renderAs(ui, { role: "OPERATOR", organizationRole: "MEMBER" });
    await userEvent.click(screen.getByRole("button", { name: /Environment: Homelab/ }));
    await screen.findByRole("menuitem", { name: "Workshop" });
    expect(screen.queryByRole("menuitem", { name: "New environment…" })).not.toBeInTheDocument();
  });

  it("shows who is signed in and signs out", async () => {
    const { ui, handlers } = sidebar();
    renderAs(ui);
    expect(screen.getByText("gavin@example.test")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Sign out" }));
    expect(handlers.onLogout).toHaveBeenCalledTimes(1);
  });
});
