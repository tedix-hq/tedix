-- schema-pg/core.ts is now authored, so this snapshot records what every
-- drizzle-pg replay already holds: the checks and partial or expression
-- indexes earlier hand-written migrations added, the billing rollup sequence,
-- the archive schemas, and foreign key names as Postgres stores them
-- (truncated to 63 bytes). Nothing changes in the database.
SELECT 1;
