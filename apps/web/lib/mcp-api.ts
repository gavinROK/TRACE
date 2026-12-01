import { InfraApiError } from "./infra-api";
import type { ClientCapability } from "./infra-types";
import type { McpClientType, McpConnection, McpSetup, McpStatus } from "./mcp-types";

const BASE_URL = process.env.NEXT_PUBLIC_TRACE_API_BASE_URL ?? "http://localhost:4000";

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${BASE_URL}${path}`, { ...init, credentials: "include", headers: { "Content-Type": "application/json", ...init?.headers } });
  if (!res.ok) {
    const body = await res.json().catch(() => ({ message: res.statusText }));
    throw new InfraApiError(res.status, Array.isArray(body.message) ? body.message.join("; ") : (body.message ?? res.statusText));
  }
  if (res.status === 204) return undefined as T;
  return res.json() as Promise<T>;
}

/**
 * The address this page itself reaches the API at, in full. Whatever the
 * deployment is — a development machine, a container install behind its
 * front end, a remote server with its own name — this is an address that
 * works from outside, because the browser is using it right now.
 */
export function apiAddressInUse(origin: string = window.location.origin): string {
  const base = BASE_URL.replace(/\/+$/, "");
  return /^https?:\/\//.test(base) ? base : `${origin}${base.startsWith("/") ? "" : "/"}${base}`;
}

/** Whether the API is served from this page's own origin — true behind TRACE's front end. */
export function apiIsSameOrigin(): boolean {
  return !/^https?:\/\//.test(BASE_URL);
}

const PEM = /^-----BEGIN CERTIFICATE-----[\sA-Za-z0-9+/=]+-----END CERTIFICATE-----\s*$/;

export const mcpApi = {
  getStatus: () => request<McpStatus>("/infra/mcp/status"),
  listConnections: (organizationId: string) => request<McpConnection[]>(`/infra/organizations/${organizationId}/mcp-connections`),
  createConnection: (organizationId: string, dto: { name: string; clientType: McpClientType; environmentIds: string[]; capabilities: ClientCapability[] }) =>
    request<McpSetup>(`/infra/organizations/${organizationId}/mcp-connections`, { method: "POST", body: JSON.stringify(dto) }),
  /** A new setup code for a connection that exists: to connect it again, which replaces its token. */
  reissue: (organizationId: string, connectionId: string) => request<McpSetup>(`/infra/organizations/${organizationId}/mcp-connections/${connectionId}/setup-code`, { method: "POST" }),
  /** Removes a connection that is no longer in use from the list. One that still works is refused: revoke it first. */
  remove: (organizationId: string, connectionId: string) => request<void>(`/infra/organizations/${organizationId}/mcp-connections/${connectionId}`, { method: "DELETE" }),
  revoke: (organizationId: string, connectionId: string) => request<void>(`/infra/organizations/${organizationId}/clients/${connectionId}`, { method: "DELETE" }),

  /**
   * This installation's own certificate authority, if it has one — the
   * front end serves its root certificate (which is public) at
   * /trace-ca.crt. Null when the server's certificate is one any
   * computer already trusts, or when the API is not behind that front
   * end at all.
   */
  async certificateAuthority(): Promise<string | null> {
    if (!apiIsSameOrigin()) return null;
    try {
      const res = await fetch("/trace-ca.crt", { credentials: "omit" });
      if (!res.ok) return null;
      const pem = (await res.text()).trim();
      return PEM.test(pem) ? pem : null;
    } catch {
      return null;
    }
  },
};

/** Whether a value can sit inside the single quotes of a connect command. The server holds the same rule. */
export function isSafeForCommand(value: string): boolean {
  return !/['\\\u0000-\u0008\u000b-\u001f]/.test(value);
}

/** Which clients the installer should add the connection to. "Another client" gets the entry printed instead. */
const CLIENT_FLAG: Record<McpClientType, string> = { "claude-desktop": "claude-desktop", "claude-code": "claude-code", other: "none" };

/**
 * Fills the server's command template. Returns null when something that
 * would go into the command could break out of its quotes — the command
 * is then not shown at all, rather than shown wrong.
 */
export function buildConnectCommand(status: Pick<McpStatus, "commands">, input: { apiUrl: string; setupCode: string; clientType: McpClientType; caPem: string | null }): string | null {
  const values = { URL: input.apiUrl, CODE: input.setupCode, CLIENT: CLIENT_FLAG[input.clientType], CA: input.caPem ?? "" };
  if (!Object.values(values).every(isSafeForCommand)) return null;
  if (!/^https?:\/\/[A-Za-z0-9.\-_~:[\]]+(\/[A-Za-z0-9.\-_~/]*)?$/.test(input.apiUrl)) return null;
  const template = input.caPem ? status.commands.localCa : status.commands.publicTls;
  return template.replace(/\{(URL|CODE|CLIENT|CA)\}/g, (_, key: keyof typeof values) => values[key]);
}
