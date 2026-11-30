CREATE TABLE "deletion_inventory_sources" (
	"organization_id" text,
	"owner_kind" text,
	"owner_id" text,
	"operation_id" text,
	"version" bigint,
	"source" text,
	"status" text NOT NULL,
	"result" jsonb NOT NULL,
	CONSTRAINT "deletion_inventory_sources_pkey" PRIMARY KEY("organization_id","owner_kind","owner_id","operation_id","version","source")
);
--> statement-breakpoint
CREATE TABLE "work_attempt_outcomes" (
	"id" text PRIMARY KEY,
	"org_id" text NOT NULL,
	"work_item_id" text NOT NULL,
	"attempt_id" text NOT NULL,
	"admission_id" text,
	"attempt_number" bigint NOT NULL,
	"work_kind" text NOT NULL,
	"risk_level" text NOT NULL,
	"project_id" text,
	"size" text,
	"tags" jsonb,
	"work_item_version" bigint,
	"executor_type" text NOT NULL,
	"executor_id" text NOT NULL,
	"tool" text,
	"model" text,
	"effort" text,
	"decider" text,
	"tokens_in" bigint,
	"tokens_out" bigint,
	"cost_micros" bigint,
	"estimated_cost_usd" double precision,
	"started_at" text NOT NULL,
	"finished_at" text NOT NULL,
	"wall_time_ms" bigint,
	"outcome" text NOT NULL,
	"reworked_at" text,
	"metadata" jsonb DEFAULT '{}' NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX "uniq_work_attempt_outcome_attempt" ON "work_attempt_outcomes" ("attempt_id");--> statement-breakpoint
CREATE INDEX "idx_work_attempt_outcome_org_grouping" ON "work_attempt_outcomes" ("org_id","work_kind","tool","model","effort");--> statement-breakpoint
CREATE INDEX "idx_work_attempt_outcome_org_finished" ON "work_attempt_outcomes" ("org_id","finished_at");--> statement-breakpoint
CREATE INDEX "idx_work_attempt_outcome_work_item" ON "work_attempt_outcomes" ("org_id","work_item_id");--> statement-breakpoint
ALTER TABLE "work_attempt_outcomes" ADD CONSTRAINT "work_attempt_outcomes_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "organizations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "work_attempt_outcomes" ADD CONSTRAINT "work_attempt_outcomes_attempt_id_work_attempts_id_fk" FOREIGN KEY ("attempt_id") REFERENCES "work_attempts"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "work_attempt_outcomes" ADD CONSTRAINT "fk_work_attempt_outcome_item_org" FOREIGN KEY ("org_id","work_item_id") REFERENCES "work_items"("org_id","id") ON DELETE CASCADE;