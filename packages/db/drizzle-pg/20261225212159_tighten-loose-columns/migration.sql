-- Columns whose writers always set a value become NOT NULL. The file runs in
-- one transaction: a row that still holds NULL, or a lock that is not granted
-- within five seconds, stops it and nothing changes. The two busiest tables
-- come last so their locks are held for the shortest time.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
-- Every payment writer names its network, so the short-name default goes.
ALTER TABLE "mcp_payment_accounts" ALTER COLUMN "network" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "mcp_payment_policies" ALTER COLUMN "network" DROP DEFAULT;--> statement-breakpoint
-- An organization without a stored features.os has never been served the OS
-- (readers require features.os = true). Store that explicitly for rows
-- inserted without features, and make it the default.
UPDATE "organizations"
SET "features" = COALESCE("features", '{}'::jsonb) || '{"os": false}'::jsonb
WHERE "features" IS NULL OR jsonb_typeof("features" -> 'os') IS DISTINCT FROM 'boolean';--> statement-breakpoint
ALTER TABLE "organizations" ALTER COLUMN "features" SET DEFAULT '{"os":false}';--> statement-breakpoint
ALTER TABLE "organizations" ALTER COLUMN "features" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "tenant_tool_policies" ALTER COLUMN "mount_descriptor" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "tenant_tool_policies" ALTER COLUMN "mount_digest" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "tenant_tool_policies" ALTER COLUMN "policy_set" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "tenant_tool_policy_mount_revisions" ALTER COLUMN "subject_key" SET NOT NULL;--> statement-breakpoint
-- A run without a recorded revision of a skill that has only ever had
-- revision 1 ran on revision 1. Any other run without a revision stops the
-- migration below.
UPDATE "skill_runs" AS run
SET "skill_revision" = 1
FROM "skill_entries" AS skill
WHERE run."skill_revision" IS NULL
	AND skill."id" = run."skill_id"
	AND skill."revision" = 1;--> statement-breakpoint
ALTER TABLE "skill_runs" ALTER COLUMN "skill_revision" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "runtime_submissions" ALTER COLUMN "phase" SET NOT NULL;
