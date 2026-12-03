/**
 * Client-side helper for calling the infra control plane directly
 * (unlike lib/trace-api.ts, which proxies the developer-intelligence
 * API through a server Route Handler with a secret bearer key). There
 * is no secret to protect here — the infra API authorizes every
 * request by cookie session (or the WebAuthn/password login that
 * issues one), so the browser can call it directly with
 * `credentials: "include"`.
 */
import type {
  InfraAccessRoute,
  CredentialEnrollmentSessionSummary,
  InfraCommandRun,
  InfraCredentialSummary,
  InfraDashboardSummary,
  InfraDeviceDetail,
  InfraDeviceSummary,
  InfraEnvironment,
  InfraMetricSample,
  InfraTopologyEdge,
  InfraTopologySnapshot,
  MapPosition,
  PlanStatus,
  SapStep,
  SapPending,
  SapAttempt,
  SapPresentedIdentity,
  InfraManagementProtocol,
  ApiClientView,
  AuditEntry,
  ClientCapability,
  DiagnosticResult,
  EnvironmentRole,
  IdentityView,
  InviteResult,
  InviteView,
  Me,
  MemberView,
  MyAccess,
  OrganizationRole,
  OrganizationSummary,
} from "./infra-types";
import type { DetectedLocalNetwork, DiscoveryCandidate, NetworkScanResult } from "./infra-discovery-types";

const BASE_URL = process.env.NEXT_PUBLIC_TRACE_API_BASE_URL ?? "http://localhost:4000";

export class InfraApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "InfraApiError";
  }
}

async function infraFetch<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${BASE_URL}${path}`, {
    ...init,
    credentials: "include",
    headers: { "Content-Type": "application/json", ...init?.headers },
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({ message: res.statusText }));
    throw new InfraApiError(res.status, body.message ?? res.statusText);
  }
  if (res.status === 204) return undefined as T;
  return res.json() as Promise<T>;
}

export const infraApi = {
  authStatus: () => infraFetch<{ needsSetup: boolean }>("/infra/auth/status"),
  me: () => infraFetch<Me>("/infra/auth/me"),
  changePassword: (currentPassword: string, newPassword: string) =>
    infraFetch<{ ok: true }>("/infra/auth/password", { method: "POST", body: JSON.stringify({ currentPassword, newPassword }) }),
  // An invitation's token goes in the body, never in an address: addresses are logged.
  describeInvite: (token: string) => infraFetch<{ email: string; organization: string; role: OrganizationRole }>("/infra/auth/invites/describe", { method: "POST", body: JSON.stringify({ token }) }),
  acceptInvite: (token: string, password: string) => infraFetch<{ email: string }>("/infra/auth/invites/accept", { method: "POST", body: JSON.stringify({ token, password }) }),

  // Who may do what. The server decides on every request; these tell the interface what to offer.
  myAccess: (environmentId: string) => infraFetch<MyAccess>(`/infra/environments/${environmentId}/access/mine`),
  listOrganizations: () => infraFetch<OrganizationSummary[]>("/infra/organizations"),
  listMembers: (organizationId: string) => infraFetch<MemberView[]>(`/infra/organizations/${organizationId}/members`),
  listInvites: (organizationId: string) => infraFetch<InviteView[]>(`/infra/organizations/${organizationId}/invites`),
  invite: (organizationId: string, dto: { email: string; role: OrganizationRole; grants?: { environmentId: string; role: EnvironmentRole }[] }) =>
    infraFetch<InviteResult>(`/infra/organizations/${organizationId}/invites`, { method: "POST", body: JSON.stringify(dto) }),
  revokeInvite: (organizationId: string, inviteId: string) => infraFetch<void>(`/infra/organizations/${organizationId}/invites/${inviteId}`, { method: "DELETE" }),
  changeMemberRole: (organizationId: string, userId: string, role: OrganizationRole) =>
    infraFetch<{ ok: true }>(`/infra/organizations/${organizationId}/members/${userId}`, { method: "PATCH", body: JSON.stringify({ role }) }),
  removeMember: (organizationId: string, userId: string) => infraFetch<void>(`/infra/organizations/${organizationId}/members/${userId}`, { method: "DELETE" }),
  setEnvironmentRole: (environmentId: string, userId: string, role: EnvironmentRole) =>
    infraFetch<{ ok: true }>(`/infra/environments/${environmentId}/access/${userId}`, { method: "PUT", body: JSON.stringify({ role }) }),
  removeEnvironmentRole: (environmentId: string, userId: string) => infraFetch<void>(`/infra/environments/${environmentId}/access/${userId}`, { method: "DELETE" }),
  listClients: (organizationId: string) => infraFetch<ApiClientView[]>(`/infra/organizations/${organizationId}/clients`),
  createClient: (organizationId: string, dto: { name: string; environmentIds: string[]; capabilities: ClientCapability[]; expiresInDays?: number }) =>
    infraFetch<ApiClientView & { token: string }>(`/infra/organizations/${organizationId}/clients`, { method: "POST", body: JSON.stringify(dto) }),
  revokeClient: (organizationId: string, clientId: string) => infraFetch<void>(`/infra/organizations/${organizationId}/clients/${clientId}`, { method: "DELETE" }),
  listOrganizationAudit: (organizationId: string, limit?: number) =>
    infraFetch<AuditEntry[]>(`/infra/organizations/${organizationId}/audit-log${limit ? `?limit=${limit}` : ""}`),

  // What a device is, and the evidence under it.
  deviceIdentity: (environmentId: string, deviceId: string) => infraFetch<IdentityView>(`/infra/environments/${environmentId}/devices/${deviceId}/identity`),
  refreshDeviceIdentity: (environmentId: string, deviceId: string) =>
    infraFetch<IdentityView>(`/infra/environments/${environmentId}/devices/${deviceId}/identity/refresh`, { method: "POST" }),
  runDiagnostic: (environmentId: string, deviceId: string, name: string) =>
    infraFetch<DiagnosticResult>(`/infra/environments/${environmentId}/devices/${deviceId}/diagnostics`, { method: "POST", body: JSON.stringify({ name }) }),
  setup: (email: string, password: string) =>
    infraFetch<{ email: string }>("/infra/auth/setup", { method: "POST", body: JSON.stringify({ email, password }) }),
  login: (email: string, password: string) =>
    infraFetch<{ ok: true }>("/infra/auth/login", { method: "POST", body: JSON.stringify({ email, password }) }),
  logout: () => infraFetch<{ ok: true }>("/infra/auth/logout", { method: "POST" }),

  listEnvironments: () => infraFetch<InfraEnvironment[]>("/infra/environments"),
  createEnvironment: (name: string, slug: string, description?: string) =>
    infraFetch<InfraEnvironment>("/infra/environments", { method: "POST", body: JSON.stringify({ name, slug, description }) }),

  getTopology: (environmentId: string) => infraFetch<InfraTopologySnapshot>(`/infra/environments/${environmentId}/topology`),
  // The map is arranged by people: connections they draw, and where they put devices. A program cannot call these.
  addTopologyLink: (environmentId: string, fromDeviceId: string, toDeviceId: string) =>
    infraFetch<InfraTopologyEdge>(`/infra/environments/${environmentId}/topology/links`, { method: "POST", body: JSON.stringify({ fromDeviceId, toDeviceId }) }),
  removeTopologyLink: (environmentId: string, relationshipId: string) =>
    infraFetch<void>(`/infra/environments/${environmentId}/topology/links/${relationshipId}`, { method: "DELETE" }),
  placeDevices: (environmentId: string, positions: Record<string, MapPosition | null>) =>
    infraFetch<{ positions: Record<string, MapPosition> }>(`/infra/environments/${environmentId}/topology/layout`, { method: "PATCH", body: JSON.stringify({ positions }) }),
  resetTopologyLayout: (environmentId: string) => infraFetch<void>(`/infra/environments/${environmentId}/topology/layout`, { method: "DELETE" }),
  getDashboardSummary: (environmentId: string) =>
    infraFetch<InfraDashboardSummary>(`/infra/environments/${environmentId}/devices/summary`),

  listDevices: (environmentId: string) => infraFetch<InfraDeviceSummary[]>(`/infra/environments/${environmentId}/devices`),
  getDevice: (environmentId: string, deviceId: string) =>
    infraFetch<InfraDeviceDetail>(`/infra/environments/${environmentId}/devices/${deviceId}`),
  createDevice: (environmentId: string, dto: Record<string, unknown>) =>
    infraFetch<InfraDeviceSummary>(`/infra/environments/${environmentId}/devices`, { method: "POST", body: JSON.stringify(dto) }),
  updateDevice: (environmentId: string, deviceId: string, dto: Record<string, unknown>) =>
    infraFetch<InfraDeviceSummary>(`/infra/environments/${environmentId}/devices/${deviceId}`, {
      method: "PATCH",
      body: JSON.stringify(dto),
    }),
  deleteDevice: (environmentId: string, deviceId: string) =>
    infraFetch<{ ok: true }>(`/infra/environments/${environmentId}/devices/${deviceId}`, { method: "DELETE" }),
  checkDeviceHealth: (environmentId: string, deviceId: string) =>
    infraFetch<{ onlineState: string; checkedAt: string; detail?: string; metricsCollected: number }>(
      `/infra/environments/${environmentId}/devices/${deviceId}/check-health`,
      { method: "POST" },
    ),
  getDeviceMetricHistory: (environmentId: string, deviceId: string, kind?: string, sinceMinutes?: number) =>
    infraFetch<InfraMetricSample[]>(
      `/infra/environments/${environmentId}/devices/${deviceId}/metrics?${new URLSearchParams({
        ...(kind ? { kind } : {}),
        ...(sinceMinutes ? { sinceMinutes: String(sinceMinutes) } : {}),
      })}`,
    ),

  createCredential: (environmentId: string, dto: { label: string; protocol: string; deviceId?: string; payload: Record<string, unknown> }) =>
    infraFetch<InfraCredentialSummary>(`/infra/environments/${environmentId}/credentials`, { method: "POST", body: JSON.stringify(dto) }),
  // Access routes: how each device is reached. Reading is open; every
  // change is refused for an AI/MCP client by the API itself.
  listRoutes: (environmentId: string, deviceId: string) =>
    infraFetch<InfraAccessRoute[]>(`/infra/environments/${environmentId}/devices/${deviceId}/routes`),
  routeAction: (environmentId: string, deviceId: string, routeId: string, action: "credential" | "accept-identity" | "confirm-host-identity" | "forget-host-identity" | "trust" | "revoke", body?: unknown) =>
    infraFetch<{ ok: true }>(`/infra/environments/${environmentId}/devices/${deviceId}/routes/${routeId}/${action}`, {
      method: "POST",
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
  // System Autonomous Prompting. What a person types into an answer is sent once, in the body, and kept nowhere here.
  nextStep: (environmentId: string, deviceId: string) => infraFetch<SapStep>(`/infra/environments/${environmentId}/devices/${deviceId}/next-step`),
  pendingSteps: (environmentId: string) => infraFetch<SapPending>(`/infra/environments/${environmentId}/pending`),
  sapProbe: (environmentId: string, deviceId: string) => infraFetch<SapStep>(`/infra/environments/${environmentId}/devices/${deviceId}/next-step/probe`, { method: "POST" }),
  sapVerify: (environmentId: string, deviceId: string) =>
    infraFetch<{ attempt: SapAttempt; step: SapStep }>(`/infra/environments/${environmentId}/devices/${deviceId}/next-step/verify`, { method: "POST" }),
  sapChooseProtocol: (environmentId: string, deviceId: string, protocol: InfraManagementProtocol) =>
    infraFetch<SapStep>(`/infra/environments/${environmentId}/devices/${deviceId}/next-step/protocol`, { method: "POST", body: JSON.stringify({ protocol }) }),
  sapIdentity: (environmentId: string, deviceId: string, protocol: InfraManagementProtocol) =>
    infraFetch<SapPresentedIdentity>(`/infra/environments/${environmentId}/devices/${deviceId}/next-step/identity`, { method: "POST", body: JSON.stringify({ protocol }) }),
  sapAnswer: (environmentId: string, deviceId: string, answer: { protocol: InfraManagementProtocol; method: string; values: Record<string, string>; hostIdentity?: string }) =>
    infraFetch<{ attempt: SapAttempt; step: SapStep }>(`/infra/environments/${environmentId}/devices/${deviceId}/next-step/answer`, { method: "POST", body: JSON.stringify(answer) }),
  getPlan: () => infraFetch<PlanStatus>("/infra/plan"),
  listCredentials: (environmentId: string) =>
    infraFetch<InfraCredentialSummary[]>(`/infra/environments/${environmentId}/credentials`),
  deleteCredential: (environmentId: string, credentialId: string) =>
    infraFetch<{ ok: true }>(`/infra/environments/${environmentId}/credentials/${credentialId}`, { method: "DELETE" }),

  execCommand: (environmentId: string, deviceName: string, command: string, timeoutMs?: number) =>
    infraFetch<InfraCommandRun>(`/infra/environments/${environmentId}/console/exec`, {
      method: "POST",
      body: JSON.stringify({ deviceName, command, timeoutMs }),
    }),
  listCommandRuns: (environmentId: string, limit?: number) =>
    infraFetch<InfraCommandRun[]>(`/infra/environments/${environmentId}/console/runs${limit ? `?limit=${limit}` : ""}`),

  performAction: (environmentId: string, deviceId: string, action: string, confirm = false, params?: Record<string, unknown>) =>
    infraFetch<{ success: boolean; detail?: string }>(`/infra/environments/${environmentId}/devices/${deviceId}/actions`, {
      method: "POST",
      body: JSON.stringify({ action, confirm, params }),
    }),

  discoverProxmox: (environmentId: string, hypervisorDeviceId: string) =>
    infraFetch<{ created: number; updated: number; totalDiscovered: number; recognized: number; possibleDuplicates: { guest: string; device: string; because: string }[] }>(
      `/infra/environments/${environmentId}/discovery/proxmox/${hypervisorDeviceId}`,
      { method: "POST" },
    ),
  listLocalInterfaces: (environmentId: string) =>
    infraFetch<Array<{ name: string; address: string; family: string; internal: boolean }>>(
      `/infra/environments/${environmentId}/discovery/interfaces`,
    ),
  detectLocalNetwork: (environmentId: string) =>
    infraFetch<DetectedLocalNetwork>(`/infra/environments/${environmentId}/discovery/local-network`),
  scanSubnet: (environmentId: string, cidr?: string) =>
    infraFetch<NetworkScanResult>(`/infra/environments/${environmentId}/discovery/scan`, {
      method: "POST",
      body: JSON.stringify({ cidr }),
    }),
  importCandidate: (environmentId: string, candidate: DiscoveryCandidate & { name: string; category: string }) =>
    infraFetch<{ device: InfraDeviceSummary; action: "created" | "merged" }>(
      `/infra/environments/${environmentId}/discovery/import`,
      {
        method: "POST",
        body: JSON.stringify({
          ip: candidate.ip,
          mac: candidate.mac,
          name: candidate.name,
          category: candidate.category,
          vendorGuess: candidate.vendorGuess,
        }),
      },
    ),

  /** TRACE v0.5: the status of the current/most recent temporary
   * credential-enrollment window Claude requested for this device —
   * never includes a secret. Null if none has ever been requested. */
  getActiveCredentialEnrollmentSession: (environmentId: string, deviceId: string) =>
    infraFetch<CredentialEnrollmentSessionSummary | null>(
      `/infra/environments/${environmentId}/devices/${deviceId}/credential-enrollment-sessions/active`,
    ),
  /** The only call that actually supplies a secret — submitted straight
   * from this browser session to TRACE's own API, never through
   * Claude or MCP. Server-side, this is also the only route that can
   * ever turn a session into a real InfraCredential. */
  completeCredentialEnrollmentSession: (environmentId: string, sessionId: string, dto: { label: string; payload: Record<string, unknown> }) =>
    infraFetch<InfraCredentialSummary>(`/infra/environments/${environmentId}/credential-enrollment-sessions/${sessionId}/complete`, {
      method: "POST",
      body: JSON.stringify(dto),
    }),
  cancelCredentialEnrollmentSession: (environmentId: string, sessionId: string) =>
    infraFetch<{ ok: true }>(`/infra/environments/${environmentId}/credential-enrollment-sessions/${sessionId}/cancel`, {
      method: "POST",
    }),

  listAuditLog: (environmentId: string, limit?: number) =>
    infraFetch<AuditEntry[]>(
      `/infra/environments/${environmentId}/audit-log${limit ? `?limit=${limit}` : ""}`,
    ),
};
