import { describe, diagnoseResponse, diagnoseTransport } from "./diagnose";
import type { FetchLike } from "./http";
import { BRIDGE_VERSION } from "./version";

export interface Enrollment {
  token: string;
  connection: { id: string; name: string; organization: string; environments: { id: string; name: string }[]; capabilities: string[]; expiresAt: string | null };
  server: { version: string };
}

export class EnrollmentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EnrollmentError";
  }
}

/**
 * Exchanges a setup code for this connection's token. The code works
 * once and for a few minutes; the token it yields goes from TRACE to
 * this process and into a file only this user can read — it is never
 * shown, printed, or passed on a command line.
 */
export async function enroll(apiUrl: string, code: string, fetch: FetchLike, hasCa: boolean): Promise<Enrollment> {
  let response;
  try {
    response = await fetch(`${apiUrl}/infra/mcp/enroll`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code, bridgeVersion: BRIDGE_VERSION }) });
  } catch (error) {
    throw new EnrollmentError(describe(diagnoseTransport(error, apiUrl, hasCa)));
  }
  const body = (await response.json().catch(() => null)) as (Enrollment & { message?: unknown; code?: unknown }) | null;
  if (response.status === 410) {
    throw new EnrollmentError("This setup code is no longer valid: it was already used, was replaced, or has expired. Make a new one in TRACE under Settings → Integrations.");
  }
  if (response.status === 429) throw new EnrollmentError("Too many attempts. Wait a minute, then try again.");
  if (!response.ok || !body || typeof body.token !== "string") {
    throw new EnrollmentError(describe(diagnoseResponse(response.status, body, apiUrl, response.headers.get("content-type"))));
  }
  return body;
}
