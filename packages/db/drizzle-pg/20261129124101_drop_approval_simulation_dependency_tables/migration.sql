-- tedix: destructive-reviewed Work-Item: cd5cd33d-70fa-42e8-9c57-deb3b1458e6f
-- Main D1 audit 558c0e38 found 0 rows in tedi_approval_simulations and
-- tedi_approval_dependency_events (writers called only by tests).
-- tedi_approval_execution_receipts rows are preserved while removing simulation_id.
-- Every drop uses IF EXISTS so a partial run can be retried.
ALTER TABLE IF EXISTS "tedi_approval_dependency_events" DROP CONSTRAINT IF EXISTS "tedi_approval_dependency_events_simulation_id_tedi_approval_simulations_id_fk";--> statement-breakpoint
ALTER TABLE IF EXISTS "tedi_approval_execution_receipts" DROP CONSTRAINT IF EXISTS "tedi_approval_execution_receipts_simulation_id_tedi_approval_simulations_id_fk";--> statement-breakpoint
DROP TABLE IF EXISTS "tedi_approval_dependency_events";--> statement-breakpoint
DROP TABLE IF EXISTS "tedi_approval_simulations";--> statement-breakpoint
ALTER TABLE IF EXISTS "tedi_approval_execution_receipts" DROP COLUMN IF EXISTS "simulation_id";