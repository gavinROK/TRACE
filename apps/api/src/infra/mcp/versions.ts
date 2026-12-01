/**
 * Whether a bridge and this server go together.
 *
 * The bridge is the small program an MCP client runs; this server serves
 * the one built with it, so the two normally match exactly. They can
 * drift when a server is upgraded and the copy on someone's computer is
 * not. Drift is only refused when it matters: below MINIMUM_BRIDGE.
 */
export const MINIMUM_BRIDGE = "0.11.0";

export interface BridgeVerdict {
  /** The version the caller said it is. Null: it did not say. */
  reported: string | null;
  /** The version this server serves. Null: none is built here. */
  current: string | null;
  compatible: boolean;
  /** True when the caller would get something newer by connecting again. */
  updateAvailable: boolean;
  message?: string;
}

function parse(version: string): [number, number, number] | null {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(version);
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}

export function compareVersions(a: string, b: string): number {
  const left = parse(a);
  const right = parse(b);
  if (!left || !right) return 0;
  for (let index = 0; index < 3; index++) if (left[index] !== right[index]) return left[index] < right[index] ? -1 : 1;
  return 0;
}

export function judgeBridge(reported: string | null | undefined, current: string | null): BridgeVerdict {
  const said = reported?.trim() || null;
  // "dev": run from source by a developer. Nothing to compare; nothing refused.
  if (!said || !parse(said)) return { reported: said, current, compatible: true, updateAvailable: false };
  if (compareVersions(said, MINIMUM_BRIDGE) < 0) {
    return {
      reported: said,
      current,
      compatible: false,
      updateAvailable: true,
      message: `This bridge (${said}) is older than this TRACE works with (${MINIMUM_BRIDGE} or newer).`,
    };
  }
  return { reported: said, current, compatible: true, updateAvailable: Boolean(current && compareVersions(said, current) < 0) };
}

export function serverVersion(): string {
  return process.env.TRACE_VERSION?.trim() || "dev";
}
