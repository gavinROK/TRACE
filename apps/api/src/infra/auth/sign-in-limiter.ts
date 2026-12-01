import { createHash } from "node:crypto";

const FREE_ATTEMPTS = 5;
const FIRST_LOCK_MS = 60_000;
const LONGEST_LOCK_MS = 15 * 60_000;
const FORGET_AFTER_MS = 60 * 60_000;
const MAX_TRACKED = 10_000;

interface Entry {
  failures: number;
  lockedUntil: number;
  lastFailureAt: number;
}

/**
 * Slows down guessing at a password.
 *
 * Counted per address that was typed, not per account and not per
 * network address: the count is kept whether or not an account exists
 * (so the answer does not reveal which addresses have one), and it does
 * not depend on seeing the caller's real network address, which TRACE
 * behind its own front end does not.
 *
 * Five wrong passwords are free. After that each further failure locks
 * that address out — one minute, then two, four, eight, up to fifteen.
 * A correct password clears it; so does an hour without failures.
 *
 * The cost is deliberate and bounded: someone who knows an address can
 * keep it locked for password sign-in. They cannot lock out a security
 * key, which is not subject to this.
 *
 * Kept in memory, per process: a restart forgets it, and it would need
 * moving to the database before running more than one API process.
 */
export class SignInLimiter {
  private readonly entries = new Map<string, Entry>();

  constructor(private readonly now: () => number = Date.now) {}

  /** Seconds until this address may try again; 0 when it may try now. */
  retryAfterSeconds(email: string): number {
    const entry = this.entries.get(keyOf(email));
    if (!entry) return 0;
    const now = this.now();
    if (now - entry.lastFailureAt > FORGET_AFTER_MS) {
      this.entries.delete(keyOf(email));
      return 0;
    }
    return entry.lockedUntil > now ? Math.ceil((entry.lockedUntil - now) / 1000) : 0;
  }

  recordFailure(email: string): void {
    const key = keyOf(email);
    const now = this.now();
    const previous = this.entries.get(key);
    const failures = previous && now - previous.lastFailureAt <= FORGET_AFTER_MS ? previous.failures + 1 : 1;
    const over = failures - FREE_ATTEMPTS;
    const lockedUntil = over >= 0 ? now + Math.min(LONGEST_LOCK_MS, FIRST_LOCK_MS * 2 ** over) : 0;
    // Re-inserting keeps the map in order of last use, so the oldest entry is the first one.
    this.entries.delete(key);
    this.entries.set(key, { failures, lockedUntil, lastFailureAt: now });
    if (this.entries.size > MAX_TRACKED) this.entries.delete(this.entries.keys().next().value as string);
  }

  recordSuccess(email: string): void {
    this.entries.delete(keyOf(email));
  }
}

function keyOf(email: string): string {
  return createHash("sha256").update(email.trim().toLowerCase(), "utf8").digest("hex");
}
