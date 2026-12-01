import type { Permission } from "./permissions";

/**
 * What each assistant tool asks of the person it runs for.
 *
 * The assistant is not a way around a role. A tool it runs on its own
 * (the read-only ones) runs as the person in the conversation; a tool
 * that needed approval runs as the person who approved it. Either way
 * that person must hold the permission the same act would need if they
 * did it by hand — so a viewer's assistant cannot check a device's
 * health, and approving a proposal takes the right to do what it
 * proposes.
 *
 * A tool missing from this table asks for `environment.manage`: an
 * unlisted tool is closed to everyone but an admin, not open.
 */
export const TOOL_PERMISSIONS: Readonly<Record<string, Permission | null>> = {
  /** Lists only the environments the caller can see; needs nothing in this one. */
  list_environments: null,
  list_devices: "environment.read",
  get_device: "environment.read",
  list_unenrolled_devices: "environment.read",
  get_topology: "environment.read",
  get_device_metrics: "environment.read",
  get_vm_inventory: "environment.read",
  list_alerts: "environment.read",
  get_venya_status: "environment.read",
  list_venya_secrets: "environment.read",
  get_audit_log: "audit.read",
  detect_local_network: "discovery.run",
  scan_network: "discovery.run",
  check_device_health: "credential.use",
  diagnose_device: "credential.use",
  verify_device_onboarding: "credential.use",
  execute_command: "command.execute",
  execute_group_command: "command.execute",
  perform_action: "command.execute",
  update_device: "device.manage",
  onboard_device: "device.manage",
  request_credential_enrollment: "credential.manage",
};

export function permissionForTool(toolName: string): Permission | null {
  return Object.prototype.hasOwnProperty.call(TOOL_PERMISSIONS, toolName) ? TOOL_PERMISSIONS[toolName] : "environment.manage";
}
