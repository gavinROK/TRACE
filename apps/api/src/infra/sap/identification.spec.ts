import { identificationOf } from "./sap.service";

const device = (over: Record<string, unknown> = {}) =>
  ({ id: "d1", name: "core-switch", category: "MANAGED_SWITCH", enrollmentStatus: "DISCOVERED", managementProtocols: [], ipAddresses: ["192.0.2.2"], macAddresses: [], probeEvidence: null, manufacturer: null, model: null, operatingSystem: null, confirmedFields: [], classification: null, ...over }) as never;
const unknown = { category: "UNKNOWN", confidence: 0, confidenceLabel: "unknown", label: "Unknown device", roles: [], reasons: [], caveats: [] };

describe("what a step says a device is", () => {
  it("is what a person set, when a person set it — above anything TRACE inferred", () => {
    const stated = identificationOf(device({ confirmedFields: ["category"], classification: unknown }));
    expect(stated).toMatchObject({ likely: "Switch", basis: "stated" });
    expect(stated.evidence[0]).toBe("A person set what kind of device this is");
  });

  it("is TRACE's own reading otherwise, and says when that is nothing", () => {
    expect(identificationOf(device({ classification: unknown }))).toMatchObject({ likely: "Unknown device", basis: "unknown" });
  });
});
