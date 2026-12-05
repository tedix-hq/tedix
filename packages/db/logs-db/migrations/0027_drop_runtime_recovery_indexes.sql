-- Active-run recovery reads the core store. Keep terminal_seen in archived
-- rows for copy verification and stop maintaining its recovery indexes here.
DROP INDEX IF EXISTS idx_tedi_runtime_events_unfinished;
DROP INDEX IF EXISTS idx_tedi_runtime_events_org_unfinished;
