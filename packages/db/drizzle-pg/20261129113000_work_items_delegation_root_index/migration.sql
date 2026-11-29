CREATE INDEX "idx_work_items_delegation_root" ON "work_items" ("org_id","delegation_root_id") WHERE "delegation_root_id" IS NOT NULL;
