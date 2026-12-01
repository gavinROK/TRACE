import { InfraApiError } from "./infra-api";
import type { VenyaConnectRequest, VenyaConnectResult, VenyaSecretInfo, VenyaStatus, VenyaSyncResult } from "./venya-types";

const BASE_URL = process.env.NEXT_PUBLIC_TRACE_API_BASE_URL ?? "http://localhost:4000";

async function venyaFetch<T>(environmentId: string, path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${BASE_URL}/infra/environments/${encodeURIComponent(environmentId)}/venya${path}`, {
    ...init,
    credentials: "include",
    headers: { "Content-Type": "application/json", ...init?.headers },
  });
  if (!res.ok) {
    const body = (await res.json().catch(() => ({ message: res.statusText }))) as { message?: string | string[] };
    // Request-validation failures come back as a list of messages.
    const message = Array.isArray(body.message) ? body.message.join("; ") : body.message;
    throw new InfraApiError(res.status, message ?? res.statusText);
  }
  return res.json() as Promise<T>;
}

/**
 * TRACE's venya integration, as the browser sees it. The session token
 * only ever travels one way (browser → API, and only if the operator
 * chooses to paste one instead of adopting the local CLI session); no
 * call here returns it.
 */
export const venyaApi = {
  getStatus: (environmentId: string) => venyaFetch<VenyaStatus>(environmentId, "/status"),

  listSecrets: (environmentId: string) =>
    venyaFetch<{ secrets: VenyaSecretInfo[] }>(environmentId, "/secrets").then((body) => body.secrets),

  connect: (environmentId: string, request: VenyaConnectRequest) =>
    venyaFetch<VenyaConnectResult>(environmentId, "/connect", { method: "POST", body: JSON.stringify(request) }),

  sync: (environmentId: string) => venyaFetch<VenyaSyncResult>(environmentId, "/sync", { method: "POST" }),

  disconnect: (environmentId: string) => venyaFetch<{ disconnected: boolean }>(environmentId, "/session", { method: "DELETE" }),
};
