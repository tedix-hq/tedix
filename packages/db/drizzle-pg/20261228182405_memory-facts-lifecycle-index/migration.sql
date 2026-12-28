-- The Brain lifecycle charts read every live fact from the table to count
-- them. This index holds all the columns they need.
CREATE INDEX CONCURRENTLY "idx_memory_facts_org_lifecycle" ON "memory_facts" ("organization_id","confidence","status","access_count","tedi_id") WHERE "archived_at" IS NULL AND "valid_to" IS NULL;
