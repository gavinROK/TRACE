import { MINIMUM_BRIDGE, compareVersions, judgeBridge } from "./versions";

describe("whether a bridge and this server go together", () => {
  it("compares versions by their numbers, not as text", () => {
    expect(compareVersions("0.9.0", "0.10.0")).toBe(-1);
    expect(compareVersions("0.11.0", "0.11.0")).toBe(0);
    expect(compareVersions("1.0.0", "0.99.9")).toBe(1);
  });

  it("refuses a bridge older than the oldest this server works with, and says which is needed", () => {
    const verdict = judgeBridge("0.9.0", "0.11.0");
    expect(verdict).toMatchObject({ compatible: false, updateAvailable: true });
    expect(verdict.message).toContain(MINIMUM_BRIDGE);
  });

  it("accepts the bridge this server serves, and notes when a newer one is there to be had", () => {
    expect(judgeBridge("0.11.0", "0.11.0")).toMatchObject({ compatible: true, updateAvailable: false });
    expect(judgeBridge("0.11.0", "0.12.0")).toMatchObject({ compatible: true, updateAvailable: true });
  });

  it("does not refuse a caller that does not say what it is, or says something that is not a version", () => {
    for (const reported of [undefined, null, "", "dev", "not-a-version"]) expect(judgeBridge(reported, "0.11.0").compatible).toBe(true);
  });
});
