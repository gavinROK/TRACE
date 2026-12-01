/** Limits that apply to every command run, whatever carries it. */

export const MIN_COMMAND_TIMEOUT_MS = 1_000;
export const MAX_COMMAND_TIMEOUT_MS = 300_000;
export const DEFAULT_COMMAND_TIMEOUT_MS = 30_000;

/** Longest command text accepted from any caller. */
export const MAX_COMMAND_LENGTH = 16_384;

/** Per stream (stdout, stderr). A run's output is stored in the command
 * history and sent to the browser, so it is bounded where it is produced
 * and again where it is stored. */
export const MAX_COMMAND_STREAM_BYTES = 1_000_000;

/** A caller-supplied timeout is advice, not authority: anything missing,
 * malformed or outside the allowed range is brought inside it. */
export function clampCommandTimeout(timeoutMs: unknown): number {
  if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs)) return DEFAULT_COMMAND_TIMEOUT_MS;
  return Math.min(Math.max(Math.floor(timeoutMs), MIN_COMMAND_TIMEOUT_MS), MAX_COMMAND_TIMEOUT_MS);
}

/** Cuts on a byte budget, drops a multi-byte character split by the cut,
 * and says that it cut. */
export function capStream(text: string, maxBytes = MAX_COMMAND_STREAM_BYTES): string {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  const kept = Buffer.from(text, "utf8").subarray(0, maxBytes).toString("utf8").replace(/�$/, "");
  return `${kept}\n...[output truncated by TRACE at ${maxBytes} bytes]`;
}

/** Accumulates a stream up to a byte budget and then discards the rest,
 * so a command that never stops printing cannot grow this process. */
export class BoundedBuffer {
  private readonly chunks: Buffer[] = [];
  private size = 0;
  private overflowed = false;

  constructor(private readonly maxBytes = MAX_COMMAND_STREAM_BYTES) {}

  append(chunk: Buffer): void {
    if (this.overflowed) return;
    const room = this.maxBytes - this.size;
    if (chunk.length > room) {
      if (room > 0) this.chunks.push(chunk.subarray(0, room));
      this.size = this.maxBytes;
      this.overflowed = true;
      return;
    }
    this.chunks.push(chunk);
    this.size += chunk.length;
  }

  toString(): string {
    const text = Buffer.concat(this.chunks).toString("utf8");
    if (!this.overflowed) return text;
    return `${text.replace(/�$/, "")}\n...[output truncated by TRACE at ${this.maxBytes} bytes]`;
  }
}
