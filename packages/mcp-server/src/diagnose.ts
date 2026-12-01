import { TransportError, type FetchLike } from "./http";
import { BRIDGE_VERSION } from "./version";

/**
 * Telling failures apart.
 *
 * "fetch failed" is not an answer. When this bridge cannot do what it
 * was asked, it says which of these went wrong and what to do about it —
 * and it never includes the token, or anything derived from it, in what
 * it says.
 */
export type FailureKind =
  | "configuration" // this bridge has not been given what it needs
  | "dns" // the name does not resolve
  | "network" // nothing answers there
  | "tls" // something answers, but its certificate is not trusted
  | "routing" // something trusted answers, but it is not TRACE's API
  | "authentication" // TRACE does not accept the token
  | "authorization" // TRACE knows the caller, and the caller may not do this
  | "compatibility" // this bridge and this TRACE do not go together
  | "server"; // TRACE itself failed

export interface Diagnosis {
  kind: FailureKind;
  /** What went wrong, in a sentence. */
  summary: string;
  /** What to do about it. */
  advice: string;
}

const RECONNECT = "Connect again from TRACE: Settings → Integrations → Connect a client.";

const TLS_CODES = new Set([
  "SELF_SIGNED_CERT_IN_CHAIN",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "UNABLE_TO_GET_ISSUER_CERT",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "CERT_HAS_EXPIRED",
  "CERT_NOT_YET_VALID",
  "ERR_TLS_CERT_ALTNAME_INVALID",
  "CERT_UNTRUSTED",
  "ERR_SSL_WRONG_VERSION_NUMBER",
  "EPROTO",
]);

/** What a failure to reach TRACE at all means. */
export function diagnoseTransport(error: unknown, apiUrl: string, hasCa: boolean): Diagnosis {
  const code = error instanceof TransportError ? error.code : (error as { cause?: { code?: string }; code?: string })?.cause?.code ?? (error as { code?: string })?.code;
  const host = safeHost(apiUrl);
  if (code === "ERR_INVALID_URL") {
    return { kind: "configuration", summary: `The address this bridge was given for TRACE ("${apiUrl}") is not a valid address.`, advice: RECONNECT };
  }
  if (code === "ENOTFOUND" || code === "EAI_AGAIN") {
    return { kind: "dns", summary: `The name ${host} could not be found.`, advice: "Check that this computer is on the network TRACE is on, and that the name is spelled as it is in TRACE's own address bar." };
  }
  if (code === "ECONNREFUSED" || code === "ETIMEDOUT" || code === "EHOSTUNREACH" || code === "ENETUNREACH" || code === "ECONNRESET" || code === "EHOSTDOWN") {
    return {
      kind: "network",
      summary: `Nothing answered at ${host} (${code}).`,
      advice: "Check that TRACE is running and reachable from this computer. In a container install the API is not on port 4000 from outside: it is at the same address as the interface, under /trace-api.",
    };
  }
  if (code && TLS_CODES.has(code)) {
    if (code === "ERR_TLS_CERT_ALTNAME_INVALID") {
      return { kind: "tls", summary: `The certificate ${host} presented was issued for a different name.`, advice: "Use the name TRACE's certificate was issued for (TRACE_HOSTNAME on the server), not an address or another name." };
    }
    if (code === "CERT_HAS_EXPIRED" || code === "CERT_NOT_YET_VALID") {
      return { kind: "tls", summary: `The certificate ${host} presented is not valid at this time (${code}).`, advice: "Check this computer's clock, and that the server's certificate has been renewed." };
    }
    if (code === "ERR_SSL_WRONG_VERSION_NUMBER" || code === "EPROTO") {
      return { kind: "tls", summary: `${host} did not answer as an HTTPS server.`, advice: "Check the address: the scheme (https) and the port must be the ones TRACE's interface uses." };
    }
    return {
      kind: "tls",
      summary: `The certificate ${host} presented is not signed by an authority this bridge trusts (${code}).`,
      advice: hasCa
        ? `The certificate authority saved for this connection does not match what the server presents now — it may have been re-created. ${RECONNECT}`
        : `TRACE is using its own certificate authority, and this connection was made without it. In TRACE, use Connect again on this connection (Settings → Integrations) and run the command it shows: the command carries the certificate. If that command has no certificate in it either, restart TRACE's proxy first (./deploy/trace up on the server).`,
    };
  }
  const detail = error instanceof Error ? error.message : String(error);
  return { kind: "network", summary: `TRACE could not be reached at ${host}: ${detail}`, advice: "Check that TRACE is running and reachable from this computer." };
}

/** What an answer from TRACE that is not a success means. `body` is whatever JSON came back, if any. */
export function diagnoseResponse(status: number, body: { message?: unknown; code?: unknown } | null, apiUrl: string, contentType: string | null): Diagnosis {
  const message = typeof body?.message === "string" ? body.message : Array.isArray(body?.message) ? body.message.join("; ") : undefined;
  const code = typeof body?.code === "string" ? body.code : undefined;
  // TRACE's API always answers in JSON. A proxy or another application answering in its place usually does not.
  const looksLikeApi = body !== null && !(contentType ?? "json").includes("html");

  if (status === 401) {
    if (code === "TOKEN_REVOKED") return { kind: "authentication", summary: "This connection was revoked in TRACE.", advice: RECONNECT };
    if (code === "TOKEN_EXPIRED") return { kind: "authentication", summary: "This connection's access has expired.", advice: RECONNECT };
    if (code === "AUTH_REQUIRED") return { kind: "authentication", summary: "TRACE was not given a token.", advice: RECONNECT };
    return {
      kind: "authentication",
      summary: "TRACE does not recognize the token this bridge presented.",
      advice: `A token belongs to one TRACE installation: one made for a development copy, or for another install, is not known to this one. ${RECONNECT}`,
    };
  }
  if (status === 403) {
    return { kind: "authorization", summary: message ?? "TRACE refused this: the connection is not allowed to do it.", advice: "This connection was given less than the request needs. Someone who administers TRACE can give it more under Settings → Integrations — or do the thing themselves." };
  }
  if (status === 404 && !looksLikeApi) {
    return {
      kind: "routing",
      summary: `${safeHost(apiUrl)} answered, but not as TRACE's API (404).`,
      advice: "The address is probably missing its path. In a container install TRACE's API is under /trace-api — for example https://trace.example:8443/trace-api.",
    };
  }
  if (status === 426 || code === "BRIDGE_TOO_OLD") {
    return { kind: "compatibility", summary: message ?? "This bridge is too old for this TRACE.", advice: RECONNECT };
  }
  if (status >= 500) {
    return { kind: "server", summary: `TRACE answered with an error (${status})${message ? `: ${message}` : ""}.`, advice: "Look at TRACE's own logs; the request reached it." };
  }
  if (!looksLikeApi) {
    return { kind: "routing", summary: `${safeHost(apiUrl)} answered (${status}), but not as TRACE's API.`, advice: "Check the address. In a container install TRACE's API is under /trace-api." };
  }
  return { kind: "server", summary: message ?? `TRACE answered ${status}.`, advice: "" };
}

export function describe(diagnosis: Diagnosis): string {
  return `${diagnosis.summary}${diagnosis.advice ? ` ${diagnosis.advice}` : ""} [${diagnosis.kind}]`;
}

function safeHost(apiUrl: string): string {
  try {
    return new URL(apiUrl).host;
  } catch {
    return "the address given";
  }
}

export interface CheckStep {
  name: string;
  ok: boolean;
  detail: string;
}

export interface CheckResult {
  ok: boolean;
  steps: CheckStep[];
  /** Set when something failed. */
  diagnosis?: Diagnosis;
  /** Who TRACE says this bridge is, when it got that far. */
  identity?: { name?: string; kind: string; organization?: string; environments?: string[]; capabilities?: string[]; expiresAt?: string | null };
}

interface Handshake {
  identity: { kind: string; name?: string; organization?: string };
  scope?: { environments?: { id: string; name: string }[] | "all"; capabilities?: string[]; expiresAt?: string | null };
  server?: { version?: string };
  bridge?: { compatible?: boolean; message?: string; current?: string | null };
}

/**
 * Checks a connection end to end, one stage at a time, and stops at the
 * first stage that fails — so the answer names the stage. Sends the
 * token only to the address the connection was set up with, over a
 * verified connection; reports nothing about the token itself.
 */
export async function checkConnection(apiUrl: string, token: string, fetch: FetchLike, hasCa: boolean): Promise<CheckResult> {
  const steps: CheckStep[] = [];
  const fail = (name: string, diagnosis: Diagnosis): CheckResult => {
    steps.push({ name, ok: false, detail: diagnosis.summary });
    return { ok: false, steps, diagnosis };
  };

  // 1. Is anything there, is it trusted, and is it TRACE's API? Asked of a route that needs no token, so that
  //    a problem with the address or the certificate is never mistaken for a problem with the token.
  const OLD_TRACE: Diagnosis = { kind: "compatibility", summary: "This TRACE is older than this bridge: it does not know about connections.", advice: "Upgrade TRACE (./deploy/trace upgrade), then connect again." };
  try {
    const response = await fetch(`${apiUrl}/infra/mcp/bridge.json`);
    const body = (await response.json().catch(() => null)) as { version?: unknown; message?: unknown } | null;
    const answeredAsApi = body !== null && typeof body === "object";
    if (!answeredAsApi) return fail("Reach TRACE", diagnoseResponse(response.status === 200 ? 404 : response.status, null, apiUrl, response.headers.get("content-type")));
    // TRACE's API answered, but has no such route: it predates connections.
    if (response.status === 404) return fail("Reach TRACE", OLD_TRACE);
  } catch (error) {
    return fail("Reach TRACE", diagnoseTransport(error, apiUrl, hasCa));
  }
  steps.push({ name: "Reach TRACE", ok: true, detail: `${safeHost(apiUrl)} answers as TRACE's API${apiUrl.startsWith("https:") ? ", over a verified connection" : ""}` });

  // 2. Does TRACE accept this token, and who does it say this is?
  let handshake: Handshake;
  try {
    const response = await fetch(`${apiUrl}/infra/mcp/handshake`, { headers: { Authorization: `Bearer ${token}`, "X-Trace-Bridge-Version": BRIDGE_VERSION } });
    const body = (await response.json().catch(() => null)) as (Handshake & { message?: unknown; code?: unknown }) | null;
    if (response.status === 404 && body) return fail("Sign in", OLD_TRACE);
    if (!response.ok || !body) return fail("Sign in", diagnoseResponse(response.status, body, apiUrl, response.headers.get("content-type")));
    handshake = body;
  } catch (error) {
    return fail("Sign in", diagnoseTransport(error, apiUrl, hasCa));
  }
  const environments = handshake.scope?.environments === "all" ? ["every environment"] : (handshake.scope?.environments ?? []).map((environment) => environment.name);
  const identity = { name: handshake.identity.name, kind: handshake.identity.kind, organization: handshake.identity.organization, environments, capabilities: handshake.scope?.capabilities, expiresAt: handshake.scope?.expiresAt };
  steps.push({ name: "Sign in", ok: true, detail: `TRACE knows this connection as ${handshake.identity.name ? `"${handshake.identity.name}"` : handshake.identity.kind}` });

  // 3. Do this bridge and this TRACE go together?
  if (handshake.bridge?.compatible === false) {
    const diagnosis: Diagnosis = { kind: "compatibility", summary: handshake.bridge.message ?? `This bridge (${BRIDGE_VERSION}) does not work with this TRACE (${handshake.server?.version ?? "unknown version"}).`, advice: RECONNECT };
    steps.push({ name: "Versions", ok: false, detail: diagnosis.summary });
    return { ok: false, steps, diagnosis, identity };
  }
  steps.push({ name: "Versions", ok: true, detail: `bridge ${BRIDGE_VERSION}, TRACE ${handshake.server?.version ?? "unknown"}` });

  // 4. Can it actually read something?
  try {
    const response = await fetch(`${apiUrl}/infra/environments`, { headers: { Authorization: `Bearer ${token}` } });
    const body = (await response.json().catch(() => null)) as unknown;
    if (!response.ok) return { ...fail("Read", diagnoseResponse(response.status, body as { message?: unknown }, apiUrl, response.headers.get("content-type"))), identity };
    const count = Array.isArray(body) ? body.length : 0;
    steps.push({ name: "Read", ok: true, detail: count === 0 ? "it may read, but no environment has been shared with it" : `it can see ${count} environment${count === 1 ? "" : "s"}` });
    if (count === 0) {
      return { ok: false, steps, identity, diagnosis: { kind: "authorization", summary: "The connection works, but no environment is shared with it.", advice: "Give it an environment in TRACE under Settings → Integrations." } };
    }
  } catch (error) {
    return { ...fail("Read", diagnoseTransport(error, apiUrl, hasCa)), identity };
  }
  return { ok: true, steps, identity };
}
