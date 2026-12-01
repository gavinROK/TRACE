/** Mirrors apps/api/src/infra/venya/venya.service.ts. Nothing here can
 * carry a venya token or a secret value — the API has no route that
 * returns either. */
export type VenyaSessionState = "not_connected" | "active" | "expired" | "unreachable";

export interface VenyaExecutorStatus {
  id: string;
  hostname: string;
  online: boolean;
  /** venya's own enrollment state: "active" | "inactive" | "revoked" */
  status: string;
  lastHeartbeat: string | null;
  version: string | null;
  /** The TRACE device mirroring this executor, if it has been imported. */
  deviceId: string | null;
}

export interface VenyaStatus {
  state: VenyaSessionState;
  serverUrl?: string;
  detail?: string;
  executors?: VenyaExecutorStatus[];
}

export interface VenyaSyncResult {
  discovered: number;
  imported: string[];
  alreadyPresent: string[];
  enrolled: string[];
  notOnline: string[];
  skipped: { executorId: string; reason: string }[];
  conflicts: string[];
  /** executors that could not be imported because something failed on TRACE's side */
  failed: { executorId: string; reason: string }[];
  /** venya devices already in inventory whose executor venya no longer lists as active */
  noLongerActive: string[];
}

export interface VenyaConnectResult {
  state: "active";
  serverUrl: string;
  /** null when the session was stored but syncing executors failed — see `inventoryError`. */
  inventory: VenyaSyncResult | null;
  inventoryError?: string;
}

/** Metadata only — venya never returns a secret's value. */
export interface VenyaSecretInfo {
  id: number;
  key: string;
  purpose?: string;
  username?: string;
  executor?: string;
}

export type VenyaConnectRequest =
  /** TRACE's server reads the session `venya login` saved on its own
   * machine — no token passes through the browser. */
  | { useLocalCliSession: true; caCertPath?: string }
  | { serverUrl: string; accessToken: string; caCertPath?: string };
