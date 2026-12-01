/**
 * The only thing this file does is call TRACE's own REST API — see
 * PRODUCT_SPEC.md section 11: "Do not build independent duplicate
 * management implementations inside the MCP server." Every operation
 * Claude can request goes through the exact same backend code path
 * (connectors, credential decryption, audit logging) as the browser
 * console. Claude never receives a credential — the API's own
 * responses never include one (see apps/api/src/infra/credentials).
 */
import { describe, diagnoseResponse, diagnoseTransport } from "./diagnose";
import type { FetchLike, FetchLikeResponse } from "./http";
import { BRIDGE_VERSION } from "./version";

export class TraceClientError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "TraceClientError";
  }
}

/** Every id an MCP client supplies ends up in a URL path. Encoding it
 * means a value such as "x/../../console/runs/<id>/cancel" stays one
 * path segment that matches nothing, instead of steering the request to
 * a different TRACE route with the service token attached. */
const seg = (value: string): string => encodeURIComponent(String(value));

export interface TraceClientConfig {
  baseUrl: string;
  /** The access token: a connection's own, or the shared service token. */
  serviceToken: string;
  /** How requests are made. Default: the platform's own fetch. */
  fetch?: FetchLike;
  /** Whether this connection has its own certificate authority — only so a TLS failure is worded correctly. */
  hasCa?: boolean;
}

export interface Handshake {
  identity: { kind: string; name?: string; organization?: string };
  server?: { version?: string };
  bridge?: { compatible?: boolean; message?: string };
}

export interface TraceDevice {
  id: string;
  name: string;
  category: string;
  ipAddresses: string[];
  managementProtocols: string[];
  enrollmentStatus: string;
  onlineState: string;
  capabilities: Array<{ protocol: string; capability: string }>;
  credentials: Array<{ id: string; protocol: string }>;
}

export class TraceClient {
  /** Set when this bridge and this TRACE do not go together: every request then says so. */
  private blocked: string | null = null;

  constructor(private readonly config: TraceClientConfig) {}

  block(reason: string): void {
    this.blocked = reason;
  }

  private async request<T>(path: string, init?: { method?: string; body?: string; headers?: Record<string, string> }): Promise<T> {
    if (this.blocked) throw new TraceClientError(426, this.blocked);
    const send = this.config.fetch ?? (globalThis.fetch as unknown as FetchLike);
    let res: FetchLikeResponse;
    try {
      res = await send(`${this.config.baseUrl}${path}`, {
        ...init,
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${this.config.serviceToken}`,
          "X-Trace-Bridge-Version": BRIDGE_VERSION,
          ...init?.headers,
        },
      });
    } catch (error) {
      // Never "fetch failed": which of the name, the network or the certificate it was, and what to do.
      throw new TraceClientError(0, describe(diagnoseTransport(error, this.config.baseUrl, Boolean(this.config.hasCa))));
    }
    if (!res.ok) {
      const body = (await res.json().catch(() => null)) as { message?: unknown; code?: unknown } | null;
      // What TRACE itself said is the best message for an ordinary refusal. Where the answer did not come
      // from TRACE's API at all, or says the token is not accepted, say what that means instead.
      const fromApi = body !== null && typeof body === "object";
      if (!fromApi || res.status === 401 || res.status >= 500) {
        throw new TraceClientError(res.status, describe(diagnoseResponse(res.status, body, this.config.baseUrl, res.headers?.get?.("content-type") ?? null)));
      }
      const message = Array.isArray(body.message) ? body.message.join("; ") : typeof body.message === "string" ? body.message : res.statusText;
      throw new TraceClientError(res.status, message);
    }
    if (res.status === 204) return undefined as T;
    return res.json() as Promise<T>;
  }

  /** Introduces this bridge to TRACE: who TRACE says it is, and whether the two versions go together. */
  handshake() {
    return this.request<Handshake>("/infra/mcp/handshake");
  }

  listEnvironments() {
    return this.request<unknown>("/infra/environments");
  }

  listDevices(environmentId: string) {
    return this.request<unknown>(`/infra/environments/${seg(environmentId)}/devices`);
  }

  getTopology(environmentId: string) {
    return this.request<unknown>(`/infra/environments/${seg(environmentId)}/topology`);
  }

  getDevice(environmentId: string, deviceId: string) {
    return this.request<TraceDevice>(`/infra/environments/${seg(environmentId)}/devices/${seg(deviceId)}`);
  }

  updateDevice(environmentId: string, deviceId: string, patch: Record<string, unknown>) {
    return this.request<TraceDevice>(`/infra/environments/${seg(environmentId)}/devices/${seg(deviceId)}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    });
  }

  detectLocalNetwork(environmentId: string) {
    return this.request<unknown>(`/infra/environments/${seg(environmentId)}/discovery/local-network`);
  }

  scanNetwork(environmentId: string, cidr?: string) {
    return this.request<unknown>(`/infra/environments/${seg(environmentId)}/discovery/scan`, {
      method: "POST",
      body: JSON.stringify({ cidr }),
    });
  }

  checkHealth(environmentId: string, deviceId: string) {
    return this.request<unknown>(`/infra/environments/${seg(environmentId)}/devices/${seg(deviceId)}/check-health`, {
      method: "POST",
    });
  }

  getMetrics(environmentId: string, deviceId: string, kind?: string, sinceMinutes?: number) {
    const query = new URLSearchParams({
      ...(kind ? { kind } : {}),
      ...(sinceMinutes ? { sinceMinutes: String(sinceMinutes) } : {}),
    });
    return this.request<unknown>(`/infra/environments/${seg(environmentId)}/devices/${seg(deviceId)}/metrics?${query}`);
  }

  getLogs(environmentId: string, limit?: number) {
    return this.request<unknown>(`/infra/environments/${seg(environmentId)}/audit-log${limit ? `?limit=${limit}` : ""}`);
  }

  executeCommand(environmentId: string, deviceName: string, command: string, timeoutMs?: number) {
    return this.request<unknown>(`/infra/environments/${seg(environmentId)}/console/exec`, {
      method: "POST",
      body: JSON.stringify({ deviceName, command, timeoutMs }),
    });
  }

  executeGroupCommand(environmentId: string, deviceNames: string[], command: string, timeoutMs?: number, confirm?: boolean) {
    return this.request<unknown>(`/infra/environments/${seg(environmentId)}/console/exec-group`, {
      method: "POST",
      body: JSON.stringify({ deviceNames, command, timeoutMs, confirm }),
    });
  }

  performAction(environmentId: string, deviceId: string, action: string, confirm?: boolean, params?: Record<string, unknown>) {
    return this.request<unknown>(`/infra/environments/${seg(environmentId)}/devices/${seg(deviceId)}/actions`, {
      method: "POST",
      body: JSON.stringify({ action, confirm, params }),
    });
  }

  getOperationStatus(environmentId: string, runId: string) {
    return this.request<unknown>(`/infra/environments/${seg(environmentId)}/console/runs/${seg(runId)}`);
  }

  /** The read side of TRACE v0.4's approval gate — checks whether a
   * pending action this client proposed (via executeCommand/
   * executeGroupCommand/performAction) has been approved/rejected yet.
   * Never approves anything itself; see docs/ARCHITECTURE.md's "MCP
   * integration" section for why that split is enforced server-side,
   * not just by this client omitting the call. */
  getPendingActionStatus(environmentId: string, pendingActionId: string) {
    return this.request<unknown>(`/infra/environments/${seg(environmentId)}/ai/pending-actions/${seg(pendingActionId)}`);
  }

  /** Read-only by construction (see connector.types.ts's DiagnosticName)
   * — never routes through the approval queue, same as checkHealth. */
  runDiagnostic(environmentId: string, deviceId: string, name: string, params?: Record<string, unknown>) {
    return this.request<unknown>(`/infra/environments/${seg(environmentId)}/devices/${seg(deviceId)}/diagnostics`, {
      method: "POST",
      body: JSON.stringify({ name, params }),
    });
  }

  /** TRACE v0.5: proposes a temporary (max 5 minute) credential-
   * enrollment window for one device — this call never carries, and
   * the API never accepts from it, an actual secret. Like
   * executeCommand/performAction, this only creates a pending action;
   * a human approving it in TRACE's dashboard is what opens the window
   * and lets them type the credential directly into TRACE's own UI. */
  requestCredentialEnrollment(environmentId: string, deviceId: string, protocol: string, label?: string) {
    return this.request<unknown>(`/infra/environments/${seg(environmentId)}/devices/${seg(deviceId)}/credential-enrollment-sessions`, {
      method: "POST",
      body: JSON.stringify({ protocol, label }),
    });
  }

  /** Read-only — reports whether a human has approved/completed/
   * cancelled/let-expire the most recent enrollment window for this
   * device. Never returns a secret: the underlying row has no field
   * capable of carrying one (see apps/api's credential-enrollment
   * module). Safe to call freely, same as checkHealth. */
  getCredentialEnrollmentStatus(environmentId: string, deviceId: string) {
    return this.request<unknown>(`/infra/environments/${seg(environmentId)}/devices/${seg(deviceId)}/credential-enrollment-sessions/active`);
  }

  /** TRACE v0.6: discover-and-configure a device by IP in one call —
   * probes a small curated port list, imports/dedupes it into
   * inventory, and sets any protocol candidate a connector actually
   * exists for. Never a claim of verified support; see
   * verifyDeviceOnboarding. */
  onboardDevice(environmentId: string, ip: string, name?: string, category?: string) {
    return this.request<unknown>(`/infra/environments/${seg(environmentId)}/onboarding/configure`, {
      method: "POST",
      body: JSON.stringify({ ip, name, category }),
    });
  }

  /** Runs a real connector health check against a device's already-
   * stored credential and, only if it comes back ONLINE, marks the
   * device ENROLLED so TRACE's scheduled polling picks it up. Never
   * gated — same precedent as checkHealth/runDiagnostic. */
  verifyDeviceOnboarding(environmentId: string, deviceId: string) {
    return this.request<unknown>(`/infra/environments/${seg(environmentId)}/onboarding/${seg(deviceId)}/verify`, { method: "POST" });
  }

  /** Read-only: whether this environment is connected to a venya core,
   * whether the session a human authorized is still usable, and which
   * executors venya reports. Never returns the session token — TRACE's
   * API has no route that does. This client deliberately has no
   * connect/sync/disconnect counterpart: TRACE refuses those for an
   * MCP actor server-side (403), so there is nothing to call. */
  getVenyaStatus(environmentId: string) {
    return this.request<unknown>(`/infra/environments/${seg(environmentId)}/venya/status`);
  }

  /** Read-only: names and descriptive metadata of the secrets venya
   * holds. venya's own API never returns a secret value, so neither
   * TRACE nor this client ever has one to leak. */
  listVenyaSecrets(environmentId: string) {
    return this.request<unknown>(`/infra/environments/${seg(environmentId)}/venya/secrets`);
  }
}
