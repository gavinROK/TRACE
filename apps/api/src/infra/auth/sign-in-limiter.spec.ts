import { SignInLimiter } from "./sign-in-limiter";

describe("SignInLimiter", () => {
  function build() {
    let now = 1_000_000;
    const limiter = new SignInLimiter(() => now);
    return { limiter, advance: (ms: number) => (now += ms), fail: (email: string, times: number) => Array.from({ length: times }).forEach(() => limiter.recordFailure(email)) };
  }

  it("lets five wrong passwords through, then locks — one minute, two, four, up to fifteen", () => {
    const t = build();
    t.fail("a@b.com", 4);
    expect(t.limiter.retryAfterSeconds("a@b.com")).toBe(0);
    t.fail("a@b.com", 1);
    expect(t.limiter.retryAfterSeconds("a@b.com")).toBe(60);
    t.advance(60_000);
    expect(t.limiter.retryAfterSeconds("a@b.com")).toBe(0);
    t.fail("a@b.com", 1);
    expect(t.limiter.retryAfterSeconds("a@b.com")).toBe(120);
    t.fail("a@b.com", 1);
    expect(t.limiter.retryAfterSeconds("a@b.com")).toBe(240);
    t.fail("a@b.com", 10);
    expect(t.limiter.retryAfterSeconds("a@b.com")).toBe(15 * 60); // never longer
  });

  it("counts per address, in any spelling — and one address does not lock another", () => {
    const t = build();
    t.fail("Person@Example.com ", 3);
    t.fail("person@example.com", 2);
    expect(t.limiter.retryAfterSeconds("PERSON@EXAMPLE.COM")).toBe(60);
    expect(t.limiter.retryAfterSeconds("other@example.com")).toBe(0);
  });

  it("a success clears the count, and so does an hour without failures", () => {
    const t = build();
    t.fail("a@b.com", 4);
    t.limiter.recordSuccess("a@b.com");
    t.fail("a@b.com", 4);
    expect(t.limiter.retryAfterSeconds("a@b.com")).toBe(0);

    t.advance(61 * 60_000);
    t.fail("a@b.com", 1); // the first failure of a new hour
    expect(t.limiter.retryAfterSeconds("a@b.com")).toBe(0);
  });

  it("does not grow without bound: the least recently used addresses are forgotten", () => {
    const t = build();
    t.fail("first@example.com", 5);
    for (let index = 0; index < 10_000; index++) t.limiter.recordFailure(`address-${index}@example.com`);
    expect(t.limiter.retryAfterSeconds("first@example.com")).toBe(0); // forgotten
    t.fail("address-9999@example.com", 4);
    expect(t.limiter.retryAfterSeconds("address-9999@example.com")).toBeGreaterThan(0); // still tracked
  });
});
