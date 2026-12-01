import { render, type RenderResult } from "@testing-library/react";
import type { ReactElement } from "react";
import { AccessProvider } from "@/components/shell/access";
import { TooltipProvider } from "@/components/ui";
import type { EnvironmentRole, Me, Permission } from "@/lib/infra-types";
import { fakeApi, type FakeApi } from "./api";

const VIEWER: Permission[] = ["environment.read"];
const OPERATOR: Permission[] = [...VIEWER, "audit.read", "discovery.run", "device.manage", "credential.use", "command.execute", "approval.decide"];
const ADMIN: Permission[] = [...OPERATOR, "route.manage", "credential.manage", "integration.manage", "environment.manage"];

/** The permissions each role carries — the same table the server holds (apps/api/src/infra/authz/permissions.ts). */
export const ROLE_PERMISSIONS: Record<EnvironmentRole, Permission[]> = { VIEWER, OPERATOR, ADMIN };
const ROLE_LABEL: Record<EnvironmentRole, string> = { VIEWER: "Viewer", OPERATOR: "Operator", ADMIN: "Admin" };

export const ME: Me = { actor: "user:1", kind: "user", email: "gavin@example.test", organizations: [{ id: "org1", name: "Home", role: "OWNER" }] } as Me;

interface As {
  role?: EnvironmentRole;
  /** The person's role in the organization that owns the environment. */
  organizationRole?: "OWNER" | "ADMIN" | "MEMBER";
  api?: FakeApi;
}

/**
 * Renders something the way the application does: inside the tooltip
 * provider, and as a signed-in person holding one role in environment
 * "env1". The role's permissions are answered by the fake API, exactly
 * as the server would answer them.
 */
export function renderAs(ui: ReactElement, { role = "ADMIN", organizationRole = "OWNER", api = fakeApi() }: As = {}): RenderResult & { api: FakeApi } {
  api.on("GET /infra/environments/env1/access/mine", { role, roleLabel: ROLE_LABEL[role], permissions: ROLE_PERMISSIONS[role], roles: [] });
  const me = { ...ME, organizations: [{ id: "org1", name: "Home", role: organizationRole }] } as Me;
  const result = render(
    <TooltipProvider>
      <AccessProvider environmentId="env1" organizationId="org1" me={me}>
        {ui}
      </AccessProvider>
    </TooltipProvider>,
  );
  return Object.assign(result, { api });
}
