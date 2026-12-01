-- Who accepted a route's host identity after being shown it (ADR 0011).
-- Additive. Identities recorded before this was required stay as they
-- are, marked as accepted on first contact rather than by a person.
ALTER TABLE "infra_access_routes" ADD COLUMN     "hostKeyAcceptedBy" TEXT;
