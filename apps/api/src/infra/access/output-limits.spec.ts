import { BoundedBuffer, DEFAULT_COMMAND_TIMEOUT_MS, MAX_COMMAND_TIMEOUT_MS, MIN_COMMAND_TIMEOUT_MS, capStream, clampCommandTimeout } from "./output-limits";

describe("clampCommandTimeout", () => {
  it("uses the default for anything that is not a usable number", () => {
    for (const value of [undefined, null, "30000", Number.NaN, Number.POSITIVE_INFINITY, {}]) {
      expect(clampCommandTimeout(value)).toBe(DEFAULT_COMMAND_TIMEOUT_MS);
    }
  });

  it("brings an out-of-range value inside the range — a caller cannot ask for an unbounded run", () => {
    expect(clampCommandTimeout(0)).toBe(MIN_COMMAND_TIMEOUT_MS);
    expect(clampCommandTimeout(-5)).toBe(MIN_COMMAND_TIMEOUT_MS);
    expect(clampCommandTimeout(86_400_000)).toBe(MAX_COMMAND_TIMEOUT_MS);
    expect(clampCommandTimeout(45_000.9)).toBe(45_000);
  });
});

describe("capStream", () => {
  it("leaves output under the limit alone", () => {
    expect(capStream("hello", 10)).toBe("hello");
  });

  it("cuts on bytes, says so, and never leaves half a character behind", () => {
    const capped = capStream("é".repeat(10), 5); // 2 bytes each: the cut lands mid-character
    expect(capped.startsWith("éé\n")).toBe(true);
    expect(capped).toContain("truncated by TRACE at 5 bytes");
    expect(capped).not.toContain("�");
  });
});

describe("BoundedBuffer", () => {
  it("keeps what fits and discards the rest, however much arrives", () => {
    const buffer = new BoundedBuffer(8);
    buffer.append(Buffer.from("12345"));
    buffer.append(Buffer.from("67890")); // only "678" fits
    for (let i = 0; i < 1000; i += 1) buffer.append(Buffer.alloc(65_536, 0x41));
    const text = buffer.toString();
    expect(text.startsWith("12345678\n")).toBe(true);
    expect(text).toContain("truncated by TRACE at 8 bytes");
    expect(Buffer.byteLength(text)).toBeLessThan(100);
  });

  it("returns exactly what was written when nothing overflowed", () => {
    const buffer = new BoundedBuffer(64);
    buffer.append(Buffer.from("line 1\n"));
    buffer.append(Buffer.from("line 2\n"));
    expect(buffer.toString()).toBe("line 1\nline 2\n");
  });
});
