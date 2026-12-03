export type InfraDeviceCategory =
  | "PHYSICAL_SERVER"
  | "VIRTUAL_MACHINE"
  | "CONTAINER"
  | "ROUTER"
  | "FIREWALL"
  | "MANAGED_SWITCH"
  | "NAS"
  | "STORAGE_DEVICE"
  | "PRINTER"
  | "KVM"
  | "WORKSTATION"
  | "GENERIC_NETWORK_DEVICE"
  | "SERVER"
  | "HYPERVISOR"
  | "ACCESS_POINT"
  | "MOBILE_DEVICE"
  | "IOT_DEVICE"
  | "UNKNOWN";

export type InfraManagementProtocol =
  | "SSH"
  | "PROXMOX_API"
  | "SNMP_V3"
  | "VENDOR_API"
  | "WINDOWS_WINRM"
  | "DOCKER_API"
  | "NONE"
  /** Reached through a venya executor — set by Settings → venya's sync, never by hand. */
  | "VENYA_AGENT";
export type InfraEnrollmentStatus = "DISCOVERED" | "PENDING" | "ENROLLED" | "ENROLLMENT_FAILED" | "DISABLED";
export type InfraOnlineState = "UNKNOWN" | "ONLINE" | "OFFLINE";

export interface InfraEnvironment {
  id: string;
  organizationId?: string;
  name: string;
  slug: string;
  description: string | null;
  deviceCount: number;
  createdAt: string;
}

export interface InfraDeviceSummary {
  id: string;
  environmentId: string;
  name: string;
  category: InfraDeviceCategory;
  manufacturer: string | null;
  model: string | null;
  operatingSystem: string | null;
  osVersion: string | null;
  ipAddresses: string[];
  macAddresses: string[];
  managementPort: number | null;
  managementProtocols: InfraManagementProtocol[];
  tags: string[];
  enrollmentStatus: InfraEnrollmentStatus;
  onlineState: InfraOnlineState;
  lastContactAt: string | null;
  discoverySource: string | null;
  discoveredAt: string;
  updatedAt: string;
  parentDevice: { id: string; name: string } | null;
  children: { id: string; name: string; category: InfraDeviceCategory; onlineState: InfraOnlineState }[];
  /** What TRACE concluded this is, and how sure it is. Null until it has been looked at. */
  identity?: { label: string; confidence: number; confidenceLabel: ConfidenceLabel } | null;
  /** Fields a person set: discovery leaves these alone. */
  confirmedFields?: string[];
}

// --- What a device is: the conclusion, and the evidence under it ---------

export type ConfidenceLabel = "high" | "likely" | "uncertain" | "unknown";

export interface IdentityAttribute {
  value: string;
  confidence: number;
  because: string;
}

export interface DeviceClassification {
  category: InfraDeviceCategory;
  confidence: number;
  confidenceLabel: ConfidenceLabel;
  label: string;
  hostname?: string;
  manufacturer?: IdentityAttribute;
  model?: IdentityAttribute;
  operatingSystem?: IdentityAttribute;
  roles: string[];
  reasons: { claim: string; because: string; weight: number }[];
  caveats: string[];
}

export interface DeviceEvidence {
  source: string;
  kind: string;
  value: string;
  detail: string | null;
  firstSeenAt: string;
  lastSeenAt: string;
}

export interface IdentityView {
  classification: DeviceClassification | null;
  identifiedAt: string | null;
  confirmedFields: string[];
  evidence: DeviceEvidence[];
}

// --- Storage, as the device itself reports it ----------------------------

export interface StorageOverview {
  /** `unknown` is an answer: the disk's own verdict could not be read. It is never shown as healthy. */
  disks: { name: string; sizeBytes?: number; model?: string; serial?: string; transport?: string; rotational?: boolean; health: "passed" | "failed" | "unknown"; healthDetail?: string }[];
  pools: { kind: "zfs" | "md"; name: string; sizeBytes?: number; usedBytes?: number; state: string; healthy: boolean }[];
  filesystems: { mount: string; type?: string; source?: string; sizeBytes: number; usedBytes: number; usedPercent: number }[];
  shares: { protocol: "NFS" | "SMB"; name: string; path?: string }[];
  /** What this reading could not establish, in plain words. */
  undetermined: string[];
}

export interface DiagnosticResult {
  name: string;
  collectedAt: string;
  output?: string;
  truncated?: boolean;
  storage?: StorageOverview;
}

// --- Who may do what ------------------------------------------------------

export type EnvironmentRole = "VIEWER" | "OPERATOR" | "ADMIN";
export type OrganizationRole = "OWNER" | "ADMIN" | "MEMBER";
export type Permission =
  | "environment.read"
  | "audit.read"
  | "discovery.run"
  | "device.manage"
  | "credential.use"
  | "command.execute"
  | "approval.decide"
  | "route.manage"
  | "credential.manage"
  | "integration.manage"
  | "environment.manage";
export type ClientCapability = "read" | "history" | "probe" | "propose";

/** What the signed-in person may do in one environment. A guide for the interface — the server decides. */
export interface MyAccess {
  role: EnvironmentRole | null;
  roleLabel: string | null;
  permissions: Permission[];
  roles: { role: EnvironmentRole; label: string; permissions: Permission[] }[];
}

export interface OrganizationSummary {
  id: string;
  name: string;
  slug: string;
  role: OrganizationRole;
}

export interface Me {
  actor: string;
  kind: "user" | "client" | "shared-token" | "system";
  email?: string | null;
  organizations?: OrganizationSummary[];
}

export interface MemberView {
  userId: string;
  email: string;
  role: OrganizationRole;
  since: string;
  environments: { environmentId: string; name: string; role: EnvironmentRole; implied: boolean }[];
}

export interface InviteView {
  id: string;
  email: string;
  role: OrganizationRole;
  expiresAt: string;
  createdAt: string;
  createdBy: string;
}

export type InviteResult = { added: true; userId: string } | { added: false; inviteId: string; token: string; expiresAt: string };

export interface ApiClientView {
  id: string;
  name: string;
  /** "mcp": a connection made under Settings → Integrations. "api": a token shown once. */
  kind?: string;
  tokenPrefix: string;
  environmentIds: string[];
  capabilities: ClientCapability[];
  createdAt: string;
  createdBy: string;
  expiresAt: string | null;
  lastUsedAt: string | null;
  revokedAt: string | null;
  usable: boolean;
}

export interface AuditEntry {
  id: string;
  actor: string;
  action: string;
  outcome: string;
  createdAt: string;
  targetType?: string | null;
  targetId?: string | null;
  detail: unknown;
}

export interface InfraMetricSample {
  id: string;
  deviceId: string;
  kind: string;
  label: string | null;
  value: number;
  unit: string;
  collectedAt: string;
}

export interface InfraCapability {
  protocol: InfraManagementProtocol;
  capability: string;
}

export interface InfraCredentialSummary {
  id: string;
  environmentId: string;
  deviceId: string | null;
  label: string;
  protocol: InfraManagementProtocol;
  createdAt: string;
  updatedAt: string;
}

export type CredentialEnrollmentStatus = "AUTHORIZED" | "COMPLETED" | "EXPIRED" | "REVOKED";

/** TRACE v0.5: the status of a temporary credential-enrollment window
 * an external MCP client (Claude) requested — never carries a secret,
 * because the underlying row has no field capable of holding one. See
 * apps/api's credential-enrollment module. */
export interface CredentialEnrollmentSessionSummary {
  id: string;
  environmentId: string;
  deviceId: string;
  protocol: InfraManagementProtocol;
  label: string | null;
  status: CredentialEnrollmentStatus;
  requestedBy: string;
  createdAt: string;
  expiresAt: string;
  completedAt: string | null;
  credentialId: string | null;
  secondsRemaining: number;
}

export interface InfraDeviceDetail extends InfraDeviceSummary {
  notes: string | null;
  /** What the provider that listed it calls it — for a Proxmox guest, its node and VM id. Read-only. */
  providerRef?: Record<string, unknown> | null;
  recentMetrics: InfraMetricSample[];
  credentials: InfraCredentialSummary[];
  capabilities: InfraCapability[];
}

export interface InfraDashboardSummary {
  totalDevices: number;
  onlineDevices: number;
  offlineDevices: number;
  unknownStateDevices: number;
  aggregateMemory: { usedBytes: number; totalBytes: number; hostsReporting: number };
  aggregateStorage: { usedBytes: number; totalBytes: number; hostsReporting: number };
}

export interface InfraTopologyNode {
  id: string;
  name: string;
  category: InfraDeviceCategory;
  onlineState: InfraOnlineState;
  enrollmentStatus: InfraEnrollmentStatus;
  parentDeviceId: string | null;
  /** Its first address, when one is recorded. An older server does not send it. */
  address?: string | null;
}

export interface InfraTopologyEdge {
  id: string;
  from: string;
  to: string;
  type: "HOSTS" | "CONNECTED_TO" | "DEPENDS_ON";
  /** Where it came from. VERIFIED: read from a system that knows. INFERRED: concluded by TRACE.
   * MANUAL: drawn on the map by a person — TRACE did not observe it. */
  kind: "VERIFIED" | "INFERRED" | "MANUAL";
}

export interface MapPosition {
  x: number;
  y: number;
}

export interface InfraTopologySnapshot {
  nodes: InfraTopologyNode[];
  edges: InfraTopologyEdge[];
  /** Where people put devices. Only devices someone moved are listed. */
  layout?: { positions: Record<string, MapPosition> };
  summary: InfraDashboardSummary;
}

/** INTERRUPTED: TRACE stopped tracking the run before it finished (an API
 * restart). Whether it completed on the device is not known. */
export type InfraCommandStatus = "PENDING" | "RUNNING" | "SUCCEEDED" | "FAILED" | "TIMED_OUT" | "CANCELLED" | "INTERRUPTED";

export interface InfraCommandRun {
  id: string | null;
  environmentId: string;
  deviceId: string | null;
  targetLabel: string;
  command: string;
  status: InfraCommandStatus;
  exitCode: number | null;
  stdout: string | null;
  stderr: string | null;
  requestedBy: string;
  startedAt: string | null;
  finishedAt: string | null;
  timeoutMs: number | null;
  createdAt: string;
  /** Where the command was sent, e.g. "ssh://10.0.0.5:22" or "venya://web-1". */
  destination?: string | null;
  /** The command named venya secrets. Its output is returned once to the
   * person who ran it and never stored (`outputStored: false`). */
  secretBearing?: boolean;
  outputStored?: boolean;
}

/** Where a management route stands, most urgent first. */
export type AccessRouteState = "identity-changed" | "trust-expired" | "credential-withheld" | "needs-credential" | "needs-identity" | "failing" | "ready" | "untested";

/** One way TRACE reaches a device: where requests go, which credential
 * is presented there, and what the host proved itself to be. */
export interface InfraAccessRoute {
  id: string;
  deviceId: string;
  protocol: InfraManagementProtocol;
  provider: "DIRECT" | "VENYA";
  endpoint: string;
  port: number | null;
  credential: { id: string; label: string; scope: "device" | "environment" } | null;
  credentialWithheldAt: string | null;
  credentialAssignedBy: string | null;
  hostKeyFingerprint: string | null;
  hostKeyPinnedAt: string | null;
  hostKeyVerifiedBy: string | null;
  /** The person who accepted this identity after being shown it. */
  hostKeyAcceptedBy: string | null;
  /** verified: compared with the host itself. accepted: a person was shown it and accepted it.
   * trusted-on-first-use: recorded before acceptance was required. */
  hostIdentity: "unknown" | "trusted-on-first-use" | "accepted" | "verified";
  state: AccessRouteState;
  lastContactAt: string | null;
  lastContactOk: boolean | null;
  lastFailureReason: string | null;
  lastIdentityMismatchAt: string | null;
  lastIdentityMismatchFingerprint: string | null;
  trustExpiresAt: string | null;
}

// --- System Autonomous Prompting: the one next step for a device ---------

export type SapStatus = "ready" | "needs-input" | "needs-action" | "blocked";
export type SapStage = "discovery" | "capabilities" | "identity" | "enrollment" | "authentication" | "managed";

export interface SapPromptField {
  name: string;
  label: string;
  kind: "text" | "secret" | "secret-multiline" | "choice";
  required: boolean;
  choices?: string[];
  placeholder?: string;
  help?: string;
  maxLength: number;
}

export interface SapAuthMethod {
  id: string;
  label: string;
  fields: SapPromptField[];
  note?: string;
}

export interface SapPrompt {
  kind: "credential" | "protocol" | "identity";
  reason: string;
  protocol?: InfraManagementProtocol;
  protocolLabel?: string;
  routeId?: string;
  endpoint?: string;
  methods?: SapAuthMethod[];
  reuse?: { credentialId: string; label: string; scope: "device" | "environment" }[];
  hostIdentity?: { kind: "ssh-host-key"; recorded: string | null; mustBeSeenFirst: boolean };
  protocols?: { protocol: InfraManagementProtocol; label: string; detected: boolean }[];
}

export interface SapStep {
  deviceId: string;
  deviceName: string;
  stage: SapStage;
  status: SapStatus;
  summary: string;
  identification: { likely: string; basis: "observed" | "inferred" | "stated" | "unknown"; evidence: string[] };
  action?: { id: "set-address" | "probe" | "verify" | "open-route"; label: string; routeId?: string };
  prompt?: SapPrompt;
  notes: string[];
}

export type SapAttempt = { ok: true } | { ok: false; kind: "authentication" | "unreachable" | "identity" | "unknown"; reason: string };

export interface SapPresentedIdentity {
  kind: "ssh-host-key";
  endpoint: string;
  presented: string;
  keyType: string | null;
  sha256: string;
  recorded: string | null;
  matchesRecorded: boolean | null;
}

export interface SapPending {
  total: number;
  ready: number;
  pending: SapStep[];
}

// --- Plan: what this installation is entitled to and what it uses --------

export type PlanLimitKey = "environments" | "devices" | "operators";

export interface PlanStatus {
  edition: "self-hosted";
  plan: { id: string; name: string; limits: Record<PlanLimitKey, number | null> };
  usage: Record<PlanLimitKey, number> & { credentials: number };
}
