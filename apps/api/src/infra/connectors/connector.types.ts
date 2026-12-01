import type {
  InfraManagementProtocol,
  InfraMetricKind,
  InfraOnlineState,
} from "@prisma/client";

/**
 * The connector interface from PRODUCT_SPEC.md section 10. A connector
 * only implements the methods its protocol actually supports — optional
 * methods being absent is how the rest of the backend (and ultimately the
 * frontend) knows not to offer a capability a device doesn't have. No
 * connector may claim a capability it cannot really perform.
 */
export interface InfraConnector {
  readonly protocol: InfraManagementProtocol;
  getCapabilities(): ConnectorCapability[];
  getHealth(target: ConnectorTarget): Promise<HealthResult>;
  getMetrics?(target: ConnectorTarget): Promise<MetricReading[]>;
  getConfiguration?(target: ConnectorTarget): Promise<Record<string, unknown>>;
  executeCommand?(
    target: ConnectorTarget,
    command: string,
    options: { timeoutMs: number; signal?: AbortSignal },
  ): Promise<CommandResult>;
  performAction?(
    target: ConnectorTarget,
    action: string,
    params?: Record<string, unknown>,
  ): Promise<ActionResult>;
  discover?(target: ConnectorTarget): Promise<DiscoveredAsset[]>;
  /** A curated, read-only inspection — unlike `executeCommand`, the
   * connector (not the caller) owns the exact command for each `name`,
   * so this can never be used to run arbitrary attacker-supplied shell
   * text. Every diagnostic is safe to run without approval; see
   * `DiagnosticName` for the fixed catalog a connector may support. */
  runDiagnostic?(
    target: ConnectorTarget,
    name: DiagnosticName,
    params?: Record<string, unknown>,
  ): Promise<DiagnosticResult>;
  /** The subset of the diagnostic catalog this connector can actually
   * run. Omitted means the full catalog (true for SSH); a connector
   * that can only honestly answer some names (venya: one fixed binary
   * per run, no shell pipelines) declares them here so nothing offers —
   * or dispatches — a diagnostic it would have to refuse. */
  getSupportedDiagnostics?(): DiagnosticName[];
  /** What the far end proves itself to be, learned without presenting
   * anything to it: no credential, no username a person chose. This is
   * what lets a person see who would receive a credential *before*
   * handing one over. Absent for protocols with no such identity. */
  probeIdentity?(host: string, port?: number): Promise<PresentedIdentity>;
  /** What a command would ask this provider for beyond running it —
   * today, which provider-held secrets it names. Parsing only; nothing
   * is contacted. Throws ConnectorError for a command it would refuse. */
  inspectCommand?(command: string): { secretKeys: string[] };
}

export type ConnectorCapability =
  | "discover"
  | "getHealth"
  | "getMetrics"
  | "getConfiguration"
  | "executeCommand"
  | "performAction"
  | "runDiagnostic";

/** The fixed, cross-protocol diagnostic catalog. Not every connector
 * implements every name — `getSupportedDiagnostics()` on a connector
 * (or, for SSH, `SSH_DIAGNOSTIC_NAMES`) says which. Adding a new
 * diagnostic means adding a name here plus one connector-side handler,
 * never a new MCP tool or approval path — every one of these is
 * read-only by construction. */
export type DiagnosticName =
  | "os_info"
  | "cpu_memory_disk"
  | "network_interfaces"
  | "service_status"
  | "system_logs"
  | "process_list"
  | "package_inventory"
  | "firewall_rules"
  | "filesystem_info"
  | "security_posture"
  /** What the system says it is: OS, virtualization, hardware vendor and
   * model, its own name and hardware addresses. Feeds device identity. */
  | "identity_facts"
  /** Disks, pools, filesystems and shares, with health where it can be
   * read — and an explicit note of what could not be determined. */
  | "storage_overview"
  /** The device's neighbour (ARP) table: which hardware address it has
   * seen for which IP address on its own network. */
  | "neighbor_table";

export interface SecurityFinding {
  severity: "info" | "low" | "medium" | "high";
  check: string;
  detail: string;
}

export interface DiagnosticResult {
  name: DiagnosticName;
  collectedAt: Date;
  /** Raw command output for a simple inspection; present for every
   * diagnostic except `security_posture`, which is summarized instead. */
  output?: string;
  /** Only for `security_posture` — structured findings rather than a
   * raw text dump, since the whole point is a scannable assessment. */
  findings?: SecurityFinding[];
  truncated?: boolean;
  /** Only for `storage_overview`. */
  storage?: StorageOverview;
}

/** What could be read about a device's storage — and, as importantly,
 * what could not. Every health value is something the system itself
 * reported; where it reported nothing, the value is "unknown", never a
 * guess, and `undetermined` says why. */
export interface StorageOverview {
  disks: { name: string; sizeBytes?: number; model?: string; serial?: string; transport?: string; rotational?: boolean; health: "passed" | "failed" | "unknown"; healthDetail?: string }[];
  pools: { kind: "zfs" | "md"; name: string; sizeBytes?: number; usedBytes?: number; state: string; healthy: boolean }[];
  filesystems: { mount: string; type?: string; source?: string; sizeBytes: number; usedBytes: number; usedPercent: number }[];
  shares: { protocol: "NFS" | "SMB"; name: string; path?: string }[];
  /** What this reading could not establish, in plain words. */
  undetermined: string[];
}

/** A credential payload decrypted just-in-time for one connector call —
 * never logged, never persisted outside InfraCredential's ciphertext. */
export interface ConnectorCredential {
  /** The credential row this was decrypted from, when it came from one. */
  id?: string;
  /** Enrolled for one device, or shared by every device in the environment. */
  scope?: "device" | "environment";
  /** The access route this credential is being presented on. */
  routeId?: string;
  /** What the host on that route has proved itself to be, if recorded. */
  hostIdentity?: string | null;
  protocol: InfraManagementProtocol;
  payload: Record<string, unknown>;
}

export interface ConnectorTarget {
  deviceId: string;
  /** Hostname or IP the connector should actually dial. */
  host: string;
  /** Protocol-specific extra addressing, e.g. a Proxmox node name + vmid. */
  metadata?: Record<string, unknown>;
  credential?: ConnectorCredential;
}

export interface HealthResult {
  onlineState: InfraOnlineState;
  checkedAt: Date;
  detail?: string;
  /** Set when the host answered with an identity other than the one on
   * record and was refused: the identity it presented. */
  hostIdentityMismatch?: string;
}

export interface MetricReading {
  kind: InfraMetricKind;
  label?: string;
  value: number;
  unit: string;
  collectedAt: Date;
}

export interface CommandResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  cancelled?: boolean;
}

export interface ActionResult {
  success: boolean;
  detail?: string;
}

export interface DiscoveredAsset {
  name: string;
  host: string;
  category: string;
  metadata?: Record<string, unknown>;
  /** Hardware addresses the provider itself assigns to this asset's
   * network interfaces (a hypervisor's configuration of a guest). */
  macAddresses?: string[];
  /** Addresses the provider's own configuration gives the asset — set
   * by whoever administers the provider. */
  configuredAddresses?: string[];
  /** Addresses the asset reports having right now (a guest agent, the
   * guest's own network stack). The guest says so; nobody checked. */
  reportedAddresses?: string[];
}

export class ConnectorError extends Error {
  constructor(
    message: string,
    override readonly cause?: unknown,
  ) {
    super(message);
    this.name = "ConnectorError";
  }
}

/** The host proved an identity other than the one on record, and the
 * connection was refused before anything was presented to it. Carries
 * what it presented, so a person can judge whether the host was
 * replaced or something is in the way. */
export class HostIdentityMismatchError extends ConnectorError {
  constructor(
    message: string,
    readonly presentedFingerprint: string,
    cause?: unknown,
  ) {
    super(message, cause);
  }
}

/** An identity a host presented, before anything was presented to it. */
export interface PresentedIdentity {
  kind: "ssh-host-key";
  /** The public key itself, base64 — the form routes record and compare. */
  fingerprint: string;
}
