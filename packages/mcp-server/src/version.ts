/**
 * The version of this bridge. A bundled build has the TRACE version it
 * was built with written in at build time; run straight from source it
 * says "dev", which a server treats as "cannot tell — do not block".
 */
declare const __TRACE_BRIDGE_VERSION__: string | undefined;

export const BRIDGE_VERSION: string = typeof __TRACE_BRIDGE_VERSION__ === "string" ? __TRACE_BRIDGE_VERSION__ : "dev";
