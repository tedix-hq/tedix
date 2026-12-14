-- Apply both constraints as one statement so either failure rolls back both.
DO $$
BEGIN
  ALTER TABLE "machine_devices" ADD CONSTRAINT "chk_machine_devices_strings"
    CHECK (length("name") BETWEEN 1 AND 100
      AND length("key_hash") = 64
      AND ("linked_by_name" IS NULL OR length("linked_by_name") <= 200));
  CREATE UNIQUE INDEX "uq_machine_devices_active_name"
    ON "machine_devices" ("org_id", "name_key") WHERE "revoked_at" IS NULL;
END;
$$;
