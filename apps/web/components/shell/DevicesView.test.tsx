import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { device } from "@/test/fixtures";
import { renderAs } from "@/test/render";
import { DevicesView } from "./DevicesView";

const DEVICES = [
  device({ id: "nas", name: "tank", category: "SERVER", ipAddresses: ["10.0.0.20"], onlineState: "ONLINE", enrollmentStatus: "ENROLLED", managementProtocols: ["SSH"], identity: { label: "Linux server sharing storage", confidence: 86, confidenceLabel: "high" } }),
  device({ id: "box", name: "living-room", category: "UNKNOWN", ipAddresses: ["10.0.0.31"], identity: { label: "Possibly a Synology NAS", confidence: 42, confidenceLabel: "uncertain" } }),
  device({ id: "sw", name: "core-switch", category: "MANAGED_SWITCH", ipAddresses: ["10.0.0.2"], confirmedFields: ["category"], identity: { label: "Network device", confidence: 55, confidenceLabel: "uncertain" } }),
];

function view(props: Partial<Parameters<typeof DevicesView>[0]> = {}) {
  const handlers = { onSelect: vi.fn(), onChanged: vi.fn(), onOpenDiscovery: vi.fn() };
  return { handlers, ui: <DevicesView environmentId="env1" devices={DEVICES} selectedId={null} {...handlers} {...props} /> };
}
const row = (name: string) => screen.getByText(name).closest("tr") as HTMLElement;

describe("DevicesView", () => {
  it("says how sure TRACE is beside anything it is not sure of, and nothing beside what it is sure of", () => {
    renderAs(view().ui);
    expect(within(row("living-room")).getByText("Possibly a Synology NAS")).toBeInTheDocument();
    expect(within(row("living-room")).getByText("Uncertain")).toBeInTheDocument();
    expect(within(row("tank")).getByText("Linux server sharing storage")).toBeInTheDocument();
    expect(within(row("tank")).queryByText(/Uncertain|Likely/)).not.toBeInTheDocument();
  });

  it("shows the kind a person set in place of TRACE's reading, and marks it as theirs", () => {
    renderAs(view().ui);
    expect(within(row("core-switch")).getByText("Switch")).toBeInTheDocument();
    expect(within(row("core-switch")).getByText("Confirmed")).toBeInTheDocument();
    expect(within(row("core-switch")).queryByText("Network device")).not.toBeInTheDocument();
  });

  it("says whether TRACE can act on a device, and over what", () => {
    renderAs(view().ui);
    expect(within(row("tank")).getByText("SSH")).toBeInTheDocument();
    expect(within(row("living-room")).getByText("Not managed")).toBeInTheDocument();
  });

  it("finds devices by name, address or what they are", async () => {
    renderAs(view().ui);
    await userEvent.type(screen.getByLabelText("Search devices"), "synology");
    expect(screen.getByText("living-room")).toBeInTheDocument();
    expect(screen.queryByText("tank")).not.toBeInTheDocument();
    expect(screen.getByText("1 shown")).toBeInTheDocument();
    await userEvent.clear(screen.getByLabelText("Search devices"));
    await userEvent.type(screen.getByLabelText("Search devices"), "10.0.0.2");
    expect(screen.getByText("tank")).toBeInTheDocument();
    expect(screen.getByText("core-switch")).toBeInTheDocument();
    expect(screen.queryByText("living-room")).not.toBeInTheDocument();
  });

  it("narrows to what is not managed", async () => {
    renderAs(view().ui);
    await userEvent.selectOptions(screen.getByLabelText("State"), "UNMANAGED");
    expect(screen.queryByText("tank")).not.toBeInTheDocument();
    expect(screen.getByText("living-room")).toBeInTheDocument();
  });

  it("opens a device from its row, by mouse or keyboard", async () => {
    const { ui, handlers } = view();
    renderAs(ui);
    await userEvent.click(row("tank"));
    expect(handlers.onSelect).toHaveBeenLastCalledWith("nas");
    row("living-room").focus();
    await userEvent.keyboard("{Enter}");
    expect(handlers.onSelect).toHaveBeenLastCalledWith("box");
  });

  it("offers discovery and adding a device to an operator", async () => {
    const { ui, handlers } = view();
    renderAs(ui, { role: "OPERATOR" });
    await userEvent.click(await screen.findByRole("button", { name: "Discover" }));
    expect(handlers.onOpenDiscovery).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: "Add device" })).toBeInTheDocument();
  });

  it("offers a viewer neither", async () => {
    renderAs(view().ui, { role: "VIEWER" });
    // Wait until the role is known, then check that nothing appeared.
    await screen.findByText("tank");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.queryByRole("button", { name: "Discover" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Add device" })).not.toBeInTheDocument();
  });

  it("points an empty environment at discovery", async () => {
    const { ui, handlers } = view({ devices: [] });
    renderAs(ui);
    await userEvent.click(await screen.findByRole("button", { name: "Discover devices" }));
    expect(handlers.onOpenDiscovery).toHaveBeenCalledTimes(1);
    expect(screen.getByText(/a network you have authorized/)).toBeInTheDocument();
  });
});
