import { SetMetadata } from "@nestjs/common";
import type { OrganizationLevel, Permission } from "./permissions";

export const REQUIRES = "trace:requires";
export const REQUIRES_ORGANIZATION = "trace:requires-organization";
export const REQUIRES_INSTALLATION_ADMIN = "trace:requires-installation-admin";
export const SIGNED_IN_ONLY = "trace:signed-in-only";

/**
 * The permission a route under `/infra/environments/:environmentId/…`
 * asks of the person calling it.
 *
 * A route that does not say gets the default, and the default is
 * closed: reading asks for `environment.read`; anything that changes
 * state asks for `environment.manage` — an admin. So a route nobody
 * annotated is one only admins can use, never one everybody can.
 */
export const Requires = (permission: Permission) => SetMetadata(REQUIRES, permission);

/** For a route under `/infra/organizations/:organizationId/…`: how much
 * standing in that organization it asks for. Default: reading asks for
 * membership, changing anything asks for an admin. */
export const RequiresOrganization = (level: OrganizationLevel) => SetMetadata(REQUIRES_ORGANIZATION, level);

/** For a setting that belongs to the installation rather than to one
 * environment or organization: only an owner or admin of an
 * organization here may change it. */
export const RequiresInstallationAdmin = () => SetMetadata(REQUIRES_INSTALLATION_ADMIN, true);

/** For a route with neither an environment nor an organization in its
 * path that any signed-in person may call (who am I, which plan). A
 * state-changing route without one of these marks is refused. */
export const SignedInOnly = () => SetMetadata(SIGNED_IN_ONLY, true);
