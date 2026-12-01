import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { fakeApi, reply } from "@/test/api";
import { deviceDetail } from "@/test/fixtures";
import { renderAs } from "@/test/render";
import { IdentityPanel } from "./IdentityPanel";

const IDENTITY = "/infra/environments/env1/devices/d1/identity";

const classification = (over: Record<string, unknown> = {}) => ({
  category: "NAS",
  confidence: 42,
  confidenceLabel: "uncertain",
  label: "Possibly a Synology NAS",
  roles: [],
  reasons: [{ claim: "Interface made by Synology", because: "the first half of its hardware address is registered to Synology", weight: 35 }],
  caveats: ["A hardware address says who made the network interface, not what the device is."],
  ...over,
});
const evidence = [
  { source: "oui", kind: "manufacturer", value: "Synology Incorporated", detail: null, firstSeenAt: "2026-11-29T10:00:00Z", lastSeenAt: "2026-11-29T10:00:00Z" },
  { source: "ssh-facts", kind: "os", value: "Debian GNU/Linux 12", detail: null, firstSeenAt: "2026-11-29T10:00:00Z", lastSeenAt: "2026-11-29T10:00:00Z" },
];
const viewOf = (over: Record<string, unknown> = {}) => ({ classification: classification(), identifiedAt: "2026-11-29T10:00:00Z", confirmedFields: [], evidence, ...over });

function setup(view: unknown, device = deviceDetail({ category: "UNKNOWN" }), role: "VIEWER" | "OPERATOR" | "ADMIN" = "ADMIN") {
  const api = fakeApi({ [`GET ${IDENTITY}`]: view });
  const onChanged = vi.fn();
  renderAs(<IdentityPanel environmentId="env1" device={device} onChanged={onChanged} />, { api, role });
  return { api, onChanged };
}

describe("IdentityPanel", () => {
  it("never shows a conclusion without how sure it is, why, and what to know before relying on it", async () => {
    setup(viewOf());
    expect(await screen.findByText("Possibly a Synology NAS")).toBeInTheDocument();
    expect(screen.getByText("Uncertain")).toBeInTheDocument();
    expect(screen.getByText(/There is some evidence, not enough to rely on/)).toBeInTheDocument();
    expect(screen.getByText("Interface made by Synology")).toBeInTheDocument();
    expect(screen.getByText(/registered to Synology/)).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent("A hardware address says who made the network interface, not what the device is.");
  });

  it("shows the observations behind a conclusion, and which of them came from signing in", async () => {
    setup(viewOf());
    await userEvent.click(await screen.findByRole("button", { name: "2 observations on record" }));
    expect(screen.getByText("Synology Incorporated")).toBeInTheDocument();
    expect(screen.getByText("Interface manufacturer")).toBeInTheDocument();
    expect(screen.getByText("Read from the device over SSH")).toBeInTheDocument();
    expect(screen.getAllByText("Signed in")).toHaveLength(1);
    expect(screen.getByText(/What was seen from outside can be imitated/)).toBeInTheDocument();
  });

  it("keeps what a person set, and shows TRACE's different reading beside it rather than replacing it", async () => {
    setup(viewOf({ confirmedFields: ["category"], classification: classification({ confidence: 88, confidenceLabel: "high", label: "Synology DiskStation" }) }), deviceDetail({ category: "SERVER", confirmedFields: ["category"] }));
    expect(await screen.findByText("Server")).toBeInTheDocument();
    expect(screen.getByText("Set by a person")).toBeInTheDocument();
    expect(screen.getByText(/TRACE's own reading is different: Synology DiskStation/)).toBeInTheDocument();
    expect(screen.getByText(/What a person set stands/)).toBeInTheDocument();
  });

  it("says so when the device has not been looked at", async () => {
    setup(viewOf({ classification: null, identifiedAt: null, evidence: [] }));
    expect(await screen.findByText("TRACE has not looked at this device yet.")).toBeInTheDocument();
    expect(screen.getByText("Unknown device")).toBeInTheDocument();
  });

  it("looks again when asked, and tells the page the device may have changed", async () => {
    const { api, onChanged } = setup(viewOf());
    api.on(`POST ${IDENTITY}/refresh`, viewOf({ classification: classification({ confidence: 90, confidenceLabel: "high", label: "Synology DiskStation DS920+", caveats: [] }) }));
    await userEvent.click(await screen.findByRole("button", { name: "Look again" }));
    expect(await screen.findByText("Synology DiskStation DS920+")).toBeInTheDocument();
    expect(screen.getByText("Identified")).toBeInTheDocument();
    expect(onChanged).toHaveBeenCalledTimes(1);
  });

  it("shows the reason when looking again is refused, and keeps what it already knew", async () => {
    const { api } = setup(viewOf());
    api.on(`POST ${IDENTITY}/refresh`, reply(403, { message: "10.0.0.5 is outside the networks this installation may scan." }));
    await userEvent.click(await screen.findByRole("button", { name: "Look again" }));
    expect(await screen.findByText(/outside the networks this installation may scan/)).toBeInTheDocument();
    expect(screen.getByText("Possibly a Synology NAS")).toBeInTheDocument();
  });

  it("does not offer a viewer the chance to probe the device", async () => {
    setup(viewOf(), deviceDetail({ category: "UNKNOWN" }), "VIEWER");
    await screen.findByText("Possibly a Synology NAS");
    expect(screen.queryByRole("button", { name: "Look again" })).not.toBeInTheDocument();
  });
});
