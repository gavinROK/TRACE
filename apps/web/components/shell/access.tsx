"use client";

import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { infraApi } from "@/lib/infra-api";
import type { EnvironmentRole, Me, MyAccess, Permission } from "@/lib/infra-types";

interface AccessValue {
  /** Whether the signed-in person holds a permission in this environment. While it is being read: no. */
  can: (permission: Permission) => boolean;
  role: EnvironmentRole | null;
  roleLabel: string | null;
  me: Me | null;
  /** The organization that owns this environment, and whether the person administers it. */
  organizationId: string | null;
  administersOrganization: boolean;
  loaded: boolean;
}

const AccessContext = createContext<AccessValue>({ can: () => false, role: null, roleLabel: null, me: null, organizationId: null, administersOrganization: false, loaded: false });

/**
 * What the signed-in person may do in the environment on screen.
 *
 * This decides only what the interface offers. Every one of these is
 * decided again by the server on every request — leaving a button out
 * here is a courtesy, not a control.
 */
export function AccessProvider({ environmentId, organizationId, me, children }: { environmentId: string; organizationId: string | null; me: Me | null; children: ReactNode }) {
  const [access, setAccess] = useState<{ environmentId: string; value: MyAccess } | null>(null);

  useEffect(() => {
    let current = true;
    infraApi
      .myAccess(environmentId)
      .then((value) => current && setAccess({ environmentId, value }))
      // If the answer cannot be read, offer nothing that changes anything. The server would refuse it anyway;
      // an interface that shows every control to someone it knows nothing about only invites the refusal.
      .catch(() => current && setAccess({ environmentId, value: { role: null, roleLabel: null, permissions: [], roles: [] } }));
    return () => {
      current = false;
    };
  }, [environmentId]);

  const value = useMemo<AccessValue>(() => {
    const mine = access?.environmentId === environmentId ? access.value : null;
    const permissions = new Set(mine?.permissions ?? []);
    const organizationRole = me?.organizations?.find((organization) => organization.id === organizationId)?.role;
    return {
      can: (permission) => permissions.has(permission),
      role: mine?.role ?? null,
      roleLabel: mine?.roleLabel ?? null,
      me,
      organizationId,
      administersOrganization: organizationRole === "OWNER" || organizationRole === "ADMIN",
      loaded: mine !== null,
    };
  }, [access, environmentId, me, organizationId]);

  return <AccessContext.Provider value={value}>{children}</AccessContext.Provider>;
}

export function useAccess(): AccessValue {
  return useContext(AccessContext);
}
