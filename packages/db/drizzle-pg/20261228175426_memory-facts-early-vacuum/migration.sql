-- Every search updates the access time of the facts it returned. At the default
-- of 20% changed rows, vacuum came so rarely that reads answered by an index
-- alone still fetched more than half of the facts from the table.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
ALTER TABLE memory_facts SET (autovacuum_vacuum_scale_factor = 0.02, autovacuum_vacuum_insert_scale_factor = 0.02);
