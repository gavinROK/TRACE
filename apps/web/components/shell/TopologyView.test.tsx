import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { InfraTopologyGraphProps } from "@/components/infra/InfraTopologyGraph";
import type { InfraTopologySnapshot } from "@/lib/infra-types";
import { fakeApi, reply } from "@/test/api";
import { renderAs } from "@/test/render";
import { TopologyView } from "./TopologyView";

// The canvas itself needs a real browser (it measures and drags); the browser tests cover it.
// Here it is replaced by something that says what it was given and lets a test do what a hand would.
vi.mock("@/components/infra/InfraTopologyGraph", () => ({
  InfraTopologyGraph: (props: InfraTopologyGraphProps) => (
    <div data-testid="map" data-can-edit={String(props.canEdit)} data-placed={JSON.stringify(props.placed)} data-devices={props.snapshot.nodes.map((node) => node.name).join(",")}>
      <button onClick={() => props.onPlace?.({ pve: { x: 120, y: 40 } })}>drag pve1</button>
      <button onClick={() => props.onLink?.("sw", "nas")}>draw switch→nas</button>
      {props.snapshot.edges.map((edge) => (
        <button key={edge.id} onClick={() => props.onSelectLink?.(edge.id)}>
          click line {edge.id}
        </button>
      ))}
    </div>
  ),
}));

const node = (id: string, name: string, category: InfraTopologySnapshot["nodes"][number]["category"], address: string | null) =>
  ({ id, name, category, onlineState: "ONLINE", enrollmentStatus: "ENROLLED", parentDeviceId: null, address }) as InfraTopologySnapshot["nodes"][number];

const SNAPSHOT: InfraTopologySnapshot = {
  nodes: [node("gw", "gateway", "ROUTER", "192.0.2.1"), node("sw", "core-switch", "MANAGED_SWITCH", "192.0.2.2"), node("pve", "pve1", "HYPERVISOR", "192.0.2.10"), node("vm", "web-1", "VIRTUAL_MACHINE", "192.0.2.21"), node("nas", "tank", "NAS", "192.0.2.30")],
  edges: [
    { id: "hosts", from: "pve", to: "vm", type: "HOSTS", kind: "VERIFIED" },
    { id: "hand", from: "gw", to: "sw", type: "CONNECTED_TO", kind: "MANUAL" },
  ],
  layout: { positions: {} },
  summary: { totalDevices: 5, onlineDevices: 5, offlineDevices: 0, unknownStateDevices: 0 } as InfraTopologySnapshot["summary"],
};

function view(snapshot: InfraTopologySnapshot = SNAPSHOT) {
  const onChanged = vi.fn();
  return { onChanged, ui: <TopologyView environmentId="env1" snapshot={snapshot} selectedId={null} onSelect={vi.fn()} onChanged={onChanged} /> };
}
const map = () => screen.getByTestId("map");
const LINKS = "/infra/environments/env1/topology/links";
const LAYOUT = "/infra/environments/env1/topology/layout";

describe("TopologyView", () => {
  it("says how much is on the map and how much of it a person drew", async () => {
    renderAs(view().ui);
    expect(await screen.findByText("5 of 5 devices · 2 connections (1 drawn by hand)")).toBeInTheDocument();
  });

  it("lets someone who may edit the inventory arrange the map, and only shows it to someone who may not", async () => {
    const operator = renderAs(view().ui, { role: "OPERATOR" });
    expect(await screen.findByRole("button", { name: "Connect devices" })).toBeInTheDocument();
    expect(map()).toHaveAttribute("data-can-edit", "true");
    operator.unmount();

    renderAs(view().ui, { role: "VIEWER" });
    await waitFor(() => expect(map()).toHaveAttribute("data-can-edit", "false"));
    expect(screen.queryByRole("button", { name: "Connect devices" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Tidy up" })).not.toBeInTheDocument();
    expect(screen.queryByText(/To build the tree/)).not.toBeInTheDocument();
  });

  it("tells an editor how to start when nobody has drawn anything yet", async () => {
    renderAs(view({ ...SNAPSHOT, edges: SNAPSHOT.edges.filter((edge) => edge.kind !== "MANUAL") }).ui);
    expect(await screen.findByText(/To build the tree, say what hangs off what/)).toBeInTheDocument();
  });

  it("keeps a place the moment a device is let go, and shows it without waiting", async () => {
    const api = fakeApi({ [`PATCH ${LAYOUT}`]: { positions: { pve: { x: 120, y: 40 } } } });
    renderAs(view().ui, { api });
    await screen.findByRole("button", { name: "Connect devices" });
    await userEvent.click(screen.getByRole("button", { name: "drag pve1" }));

    await waitFor(() => expect(api.sent(`PATCH ${LAYOUT}`)).toHaveLength(1));
    expect(api.sent(`PATCH ${LAYOUT}`)[0].body).toEqual({ positions: { pve: { x: 120, y: 40 } } });
    expect(JSON.parse(map().getAttribute("data-placed")!)).toEqual({ pve: { x: 120, y: 40 } });
    // Now that something was placed by hand, it can be undone.
    expect(await screen.findByRole("button", { name: "Tidy up" })).toBeInTheDocument();
  });

  it("does not go on showing a place the server refused to keep", async () => {
    const api = fakeApi({ [`PATCH ${LAYOUT}`]: reply(403, { message: "This needs the Operator role in this environment — you have Viewer." }) });
    const { ui, onChanged } = view();
    renderAs(ui, { api });
    await screen.findByRole("button", { name: "Connect devices" });
    await userEvent.click(screen.getByRole("button", { name: "drag pve1" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("This needs the Operator role");
    expect(JSON.parse(map().getAttribute("data-placed")!)).toEqual({});
    expect(onChanged).toHaveBeenCalled();
  });

  it("draws a connection when a line is dragged between two devices, then reads the map again", async () => {
    const api = fakeApi({ [`POST ${LINKS}`]: { id: "new", from: "sw", to: "nas", type: "CONNECTED_TO", kind: "MANUAL" } });
    const { ui, onChanged } = view();
    renderAs(ui, { api });
    await screen.findByRole("button", { name: "Connect devices" });
    await userEvent.click(screen.getByRole("button", { name: "draw switch→nas" }));

    await waitFor(() => expect(onChanged).toHaveBeenCalled());
    expect(api.sent(`POST ${LINKS}`)[0].body).toEqual({ fromDeviceId: "sw", toDeviceId: "nas" });
  });

  it("says why when the server will not draw a connection", async () => {
    const api = fakeApi({ [`POST ${LINKS}`]: reply(409, { message: "core-switch already hangs off tank, directly or through other devices. Remove that connection first." }) });
    const { ui, onChanged } = view();
    renderAs(ui, { api });
    await screen.findByRole("button", { name: "Connect devices" });
    await userEvent.click(screen.getByRole("button", { name: "draw switch→nas" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("already hangs off tank");
    expect(onChanged).not.toHaveBeenCalled();
  });

  it("connects two devices without dragging anything: what a device is plugged into is the upstream end", async () => {
    const api = fakeApi({ [`POST ${LINKS}`]: { id: "new", from: "sw", to: "nas", type: "CONNECTED_TO", kind: "MANUAL" } });
    const { ui, onChanged } = view();
    renderAs(ui, { api });
    await userEvent.click(await screen.findByRole("button", { name: "Connect devices" }));
    const dialog = screen.getByRole("dialog", { name: "Connect devices" });
    const connect = within(dialog).getByRole("button", { name: "Connect" });
    expect(connect).toBeDisabled();

    await userEvent.selectOptions(within(dialog).getByLabelText("This device"), "tank");
    // A device cannot be plugged into itself: it is not offered.
    expect(within(within(dialog).getByLabelText("is plugged into")).queryByRole("option", { name: "tank" })).not.toBeInTheDocument();
    await userEvent.selectOptions(within(dialog).getByLabelText("is plugged into"), "core-switch");
    await userEvent.click(connect);

    await waitFor(() => expect(onChanged).toHaveBeenCalled());
    expect(api.sent(`POST ${LINKS}`)[0].body).toEqual({ fromDeviceId: "sw", toDeviceId: "nas" });
  });

  it("lists what was drawn by hand, and takes one back from there", async () => {
    const api = fakeApi({ [`DELETE ${LINKS}/hand`]: reply(204) });
    const { ui, onChanged } = view();
    renderAs(ui, { api });
    await userEvent.click(await screen.findByRole("button", { name: "Connect devices" }));
    const drawn = within(screen.getByRole("list", { name: "Connections drawn by hand" }));
    // Only the hand-drawn one: what the hypervisor reported is not anyone's to remove.
    expect(drawn.getAllByRole("listitem")).toHaveLength(1);
    expect(drawn.getByRole("listitem")).toHaveTextContent("core-switch is plugged into gateway");
    await userEvent.click(drawn.getByRole("button", { name: "Remove the connection between gateway and core-switch" }));

    await waitFor(() => expect(onChanged).toHaveBeenCalled());
    expect(api.sent(`DELETE ${LINKS}/hand`)).toHaveLength(1);
  });

  it("says what a clicked line is and where it came from; one a person drew can be removed, one TRACE recorded cannot", async () => {
    const api = fakeApi({ [`DELETE ${LINKS}/hand`]: reply(204) });
    const { ui, onChanged } = view();
    renderAs(ui, { api });
    await screen.findByRole("button", { name: "Connect devices" });

    await userEvent.click(screen.getByRole("button", { name: "click line hosts" }));
    let selected = within(screen.getByRole("region", { name: "Selected connection" }));
    expect(screen.getByRole("region", { name: "Selected connection" })).toHaveTextContent("pve1 hosts web-1· read from a device that knows");
    expect(selected.queryByRole("button", { name: "Remove connection" })).not.toBeInTheDocument();
    expect(selected.getByText(/TRACE keeps this one/)).toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "click line hand" }));
    selected = within(screen.getByRole("region", { name: "Selected connection" }));
    expect(screen.getByRole("region", { name: "Selected connection" })).toHaveTextContent("gateway connected to core-switch· drawn by a person");
    await userEvent.click(selected.getByRole("button", { name: "Remove connection" }));

    await waitFor(() => expect(onChanged).toHaveBeenCalled());
    expect(api.sent(`DELETE ${LINKS}/hand`)).toHaveLength(1);
    expect(screen.queryByRole("region", { name: "Selected connection" })).not.toBeInTheDocument();
  });

  it("shows a viewer what a line is, without offering to remove it", async () => {
    renderAs(view().ui, { role: "VIEWER" });
    await waitFor(() => expect(map()).toHaveAttribute("data-can-edit", "false"));
    await userEvent.click(screen.getByRole("button", { name: "click line hand" }));
    const selected = screen.getByRole("region", { name: "Selected connection" });
    expect(selected).toHaveTextContent("drawn by a person");
    expect(within(selected).queryByRole("button", { name: "Remove connection" })).not.toBeInTheDocument();
  });

  it("tidies up only after being asked twice, and forgets every place when it does", async () => {
    const api = fakeApi({ [`DELETE ${LAYOUT}`]: reply(204) });
    const { ui, onChanged } = view({ ...SNAPSHOT, layout: { positions: { pve: { x: 5, y: 5 }, nas: { x: 9, y: 9 } } } });
    renderAs(ui, { api });
    await userEvent.click(await screen.findByRole("button", { name: "Tidy up" }));
    const dialog = screen.getByRole("dialog", { name: "Tidy up the map?" });
    expect(dialog).toHaveTextContent("2 devices were placed by hand.");
    expect(api.sent(`DELETE ${LAYOUT}`)).toHaveLength(0);

    await userEvent.click(within(dialog).getByRole("button", { name: "Tidy up" }));
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
    expect(api.sent(`DELETE ${LAYOUT}`)).toHaveLength(1);
    expect(JSON.parse(map().getAttribute("data-placed")!)).toEqual({});
  });

  it("narrows the map by name, address or kind, and keeps only the lines between what is left", async () => {
    renderAs(view().ui);
    await screen.findByRole("button", { name: "Connect devices" });
    await userEvent.type(screen.getByLabelText("Search devices"), "192.0.2.1");
    expect(map()).toHaveAttribute("data-devices", "gateway,pve1");
    expect(screen.queryByRole("button", { name: /click line/ })).not.toBeInTheDocument();
    await userEvent.clear(screen.getByLabelText("Search devices"));
    await userEvent.selectOptions(screen.getByLabelText("Kind"), "HYPERVISOR");
    expect(map()).toHaveAttribute("data-devices", "pve1");
  });
});
