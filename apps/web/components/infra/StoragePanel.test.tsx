import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { fakeApi, reply } from "@/test/api";
import { renderAs } from "@/test/render";
import { StoragePanel } from "./StoragePanel";

const DIAGNOSTIC = "POST /infra/environments/env1/devices/d1/diagnostics";
const GB = 1024 ** 3;

const storage = {
  disks: [
    { name: "sda", sizeBytes: 4000 * GB, model: "WDC WD40EFAX", transport: "sata", rotational: true, health: "passed" },
    { name: "sdb", sizeBytes: 4000 * GB, model: "WDC WD40EFAX", transport: "sata", rotational: true, health: "failed", healthDetail: "SMART overall-health self-assessment test result: FAILED!" },
    { name: "sdc", sizeBytes: 500 * GB, health: "unknown" },
  ],
  pools: [{ kind: "zfs", name: "tank", sizeBytes: 7000 * GB, usedBytes: 3500 * GB, state: "DEGRADED", healthy: false }],
  filesystems: [{ mount: "/tank", type: "zfs", sizeBytes: 7000 * GB, usedBytes: 6650 * GB, usedPercent: 95 }],
  shares: [{ protocol: "SMB", name: "media", path: "/tank/media" }],
  undetermined: ["smartctl is not installed: disk health could not be read for sdc."],
};

async function read(result: unknown) {
  const api = fakeApi({ [DIAGNOSTIC]: result });
  renderAs(<StoragePanel environmentId="env1" deviceId="d1" manageable />, { api, role: "OPERATOR" });
  await userEvent.click(await screen.findByRole("button", { name: "Read storage" }));
  return api;
}

describe("StoragePanel", () => {
  it("reports a failing disk and a degraded pool as the device reported them, and says it repairs nothing", async () => {
    await read({ storage });
    const problem = (await screen.findByText("This device reports a storage problem")).closest('[role="alert"]') as HTMLElement;
    expect(problem).toHaveTextContent("Disk sdb reports a failing health check: SMART overall-health self-assessment test result: FAILED!");
    expect(problem).toHaveTextContent("Pool tank is degraded.");
    expect(problem).toHaveTextContent("TRACE reports this; it does not repair, rebuild or reformat anything.");
  });

  it("never calls a disk healthy when its own verdict could not be read", async () => {
    await read({ storage });
    const disk = (await screen.findByText("sdc")).closest("li") as HTMLElement;
    expect(within(disk).getByText("Not determined")).toBeInTheDocument();
    expect(within(disk).queryByText(/Passed|Healthy/i)).not.toBeInTheDocument();
    expect(screen.getByText("What could not be determined").closest('[role="alert"]')).toHaveTextContent("smartctl is not installed");
  });

  it("shows filesystems with how full they are, and what is shared without calling the device a NAS", async () => {
    await read({ storage });
    expect(await screen.findByRole("progressbar", { name: /\/tank/ })).toHaveAttribute("aria-valuenow", "95");
    expect(screen.getByText("media")).toBeInTheDocument();
    expect(screen.getByText(/A device that shares storage is not necessarily a NAS/)).toBeInTheDocument();
  });

  it("offers nothing that would change the device, and asks only for the one fixed read", async () => {
    const api = await read({ storage });
    expect(api.sent(DIAGNOSTIC).map((call) => call.body)).toEqual([{ name: "storage_overview" }]);
    await screen.findByText("sda");
    const offered = screen.getAllByRole("button").map((button) => button.textContent?.trim());
    expect(offered).toEqual(["Read again"]);
  });

  it("says the storage could not be read rather than showing an empty, healthy-looking page", async () => {
    await read(reply(502, { message: "SSH connection failed: connect ECONNREFUSED 10.0.0.20:22" }));
    expect(await screen.findByText("Storage could not be read")).toBeInTheDocument();
    expect(screen.getByText(/ECONNREFUSED/)).toBeInTheDocument();
    expect(screen.queryByText("Disks")).not.toBeInTheDocument();
  });

  it("says so when the device answered with nothing readable", async () => {
    await read({ output: "garbage" });
    expect(await screen.findByText(/not with anything TRACE could read as storage/)).toBeInTheDocument();
  });

  it("does not sign in to the device until asked", async () => {
    const api = fakeApi();
    renderAs(<StoragePanel environmentId="env1" deviceId="d1" manageable />, { api, role: "OPERATOR" });
    await screen.findByRole("button", { name: "Read storage" });
    expect(api.calls.filter((call) => call.method === "POST")).toHaveLength(0);
  });

  it("tells a viewer that reading storage signs in to the device, and does not offer it", async () => {
    renderAs(<StoragePanel environmentId="env1" deviceId="d1" manageable />, { role: "VIEWER" });
    expect(await screen.findByText("Reading storage signs in to the device")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Read storage" })).not.toBeInTheDocument();
  });

  it("explains that a device not managed over SSH has no storage to read yet", () => {
    renderAs(<StoragePanel environmentId="env1" deviceId="d1" manageable={false} />);
    expect(screen.getByText("Storage is read from the device itself")).toBeInTheDocument();
  });
});
