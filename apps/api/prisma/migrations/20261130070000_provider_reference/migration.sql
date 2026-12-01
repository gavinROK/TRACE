-- What a provider calls a device it listed — for a Proxmox guest, its
-- node and VM id. Until now this was kept, as JSON, in the free-text
-- notes field: a person's own note replaced it (and broke actions on
-- that guest), and the next discovery replaced the note. It gets its own
-- column; only the provider's discovery writes it.
ALTER TABLE "infra_devices" ADD COLUMN "providerRef" JSONB;

-- Move what discovery wrote there. A note that is not such a reference —
-- anything a person wrote — stays exactly where it is.
DO $$
DECLARE
  device RECORD;
  parsed JSONB;
BEGIN
  FOR device IN SELECT "id", "notes" FROM "infra_devices" WHERE "notes" IS NOT NULL AND "notes" ~ '^\s*\{' LOOP
    BEGIN
      parsed := device."notes"::jsonb;
    EXCEPTION WHEN others THEN
      CONTINUE;
    END;
    IF jsonb_typeof(parsed) = 'object' AND jsonb_exists(parsed, 'vmid') THEN
      UPDATE "infra_devices" SET "providerRef" = parsed, "notes" = NULL WHERE "id" = device."id";
    END IF;
  END LOOP;
END $$;
