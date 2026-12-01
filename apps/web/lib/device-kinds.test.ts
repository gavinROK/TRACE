import { describe, expect, it } from "vitest";
import { describeActor, formatBytes, kindOf, timeAgo } from "./device-kinds";

describe("kindOf", () => {
  const identity = { label: "Synology DiskStation", confidence: 88, confidenceLabel: "high" as const };

  it("shows what TRACE concluded, with how sure it is", () => {
    expect(kindOf({ category: "UNKNOWN", identity, confirmedFields: [] })).toEqual({ label: "Synology DiskStation", confidence: "high", setByPerson: false });
  });

  it("shows a person's choice of kind in place of a conclusion, and says a person set it", () => {
    expect(kindOf({ category: "SERVER", identity, confirmedFields: ["category"] })).toEqual({ label: "Server", setByPerson: true });
  });

  it("falls back to the stored kind when nothing has been concluded", () => {
    expect(kindOf({ category: "NAS", identity: null, confirmedFields: [] })).toEqual({ label: "NAS", setByPerson: false });
  });

  it("claims no confidence for a kind that came from the stored category alone", () => {
    expect(kindOf({ category: "ROUTER", identity: null, confirmedFields: [] }).confidence).toBeUndefined();
  });
});

describe("formatBytes", () => {
  it("writes sizes the way a person reads them", () => {
    expect(formatBytes(0)).toBe("0 B");
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(1536)).toBe("1.5 KB");
    expect(formatBytes(4 * 1024 ** 4)).toBe("4.0 TB");
    expect(formatBytes(250 * 1024 ** 3)).toBe("250 GB");
  });

  it("shows a dash, not a number, for a size it was not given", () => {
    expect(formatBytes(undefined)).toBe("—");
    expect(formatBytes(null)).toBe("—");
    expect(formatBytes(Number.NaN)).toBe("—");
  });
});

describe("timeAgo", () => {
  const now = Date.parse("2026-11-30T12:00:00Z");

  it("says how long ago something happened", () => {
    expect(timeAgo("2026-11-30T11:59:40Z", now)).toBe("just now");
    expect(timeAgo("2026-11-30T11:57:00Z", now)).toBe("3 minutes ago");
    expect(timeAgo("2026-11-30T11:00:00Z", now)).toBe("1 hour ago");
    expect(timeAgo("2026-11-28T12:00:00Z", now)).toBe("2 days ago");
  });

  it("says never for something that has not happened, and a dash for a date it cannot read", () => {
    expect(timeAgo(null, now)).toBe("never");
    expect(timeAgo("not a date", now)).toBe("—");
  });
});

describe("describeActor", () => {
  it("tells a person, a program and TRACE itself apart", () => {
    expect(describeActor("user:1", "user:1")).toBe("you");
    expect(describeActor("user:2", "user:1")).toBe("another person");
    expect(describeActor("client:abc")).toBe("an API client");
    expect(describeActor("claude-mcp")).toBe("an AI client (shared token)");
    expect(describeActor("system:discovery")).toBe("TRACE");
  });
});
