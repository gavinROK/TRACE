-- Topology a person arranges (ADR 0017). Additive: nothing existing changes.
--
--  * A relationship can be MANUAL — drawn on the map by a person — and
--    then records who drew it. What TRACE recorded itself is untouched.
--  * Where people put devices on the map is kept, one row per environment.
ALTER TYPE "InfraRelationshipKind" ADD VALUE 'MANUAL';

ALTER TABLE "infra_relationships" ADD COLUMN "createdBy" TEXT;

CREATE TABLE "infra_topology_layouts" (
    "environmentId" TEXT NOT NULL,
    "positions" JSONB NOT NULL,
    "updatedBy" TEXT NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "infra_topology_layouts_pkey" PRIMARY KEY ("environmentId")
);

ALTER TABLE "infra_topology_layouts" ADD CONSTRAINT "infra_topology_layouts_environmentId_fkey" FOREIGN KEY ("environmentId") REFERENCES "infra_environments"("id") ON DELETE CASCADE ON UPDATE CASCADE;
