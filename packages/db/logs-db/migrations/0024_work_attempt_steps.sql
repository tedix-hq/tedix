-- Logs database schema, rendered by scripts/logs-db-schema.ts.
-- Log tables without foreign keys, plus logs-local metadata.
CREATE TABLE "work_attempt_steps" (
	"id" text PRIMARY KEY,
	"org_id" text NOT NULL,
	"work_item_id" text NOT NULL,
	"attempt_id" text NOT NULL,
	"seq" integer NOT NULL,
	"at" integer NOT NULL,
	"kind" text NOT NULL,
	"text" text NOT NULL,
	"choices" text
);
CREATE UNIQUE INDEX "uniq_work_attempt_step_seq" ON "work_attempt_steps" ("attempt_id", "seq");
CREATE INDEX "idx_work_attempt_steps_item_attempt_seq" ON "work_attempt_steps" ("work_item_id", "attempt_id", "seq");
CREATE INDEX "idx_work_attempt_steps_org" ON "work_attempt_steps" ("org_id");
CREATE TRIGGER "work_attempt_steps_organization_purge_insert" BEFORE INSERT ON "work_attempt_steps" WHEN EXISTS (SELECT 1 FROM log_deletion_fences WHERE organization_id = NEW.org_id) BEGIN SELECT RAISE(ABORT, 'Organization log storage has been purged'); END;
CREATE TRIGGER "work_attempt_steps_organization_purge_update" BEFORE UPDATE ON "work_attempt_steps" WHEN EXISTS (SELECT 1 FROM log_deletion_fences WHERE organization_id = NEW.org_id) BEGIN SELECT RAISE(ABORT, 'Organization log storage has been purged'); END;
