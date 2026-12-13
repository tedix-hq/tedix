CREATE INDEX CONCURRENTLY "idx_work_items_org_id_prefix" ON "work_items" ("org_id","id" COLLATE "C");
