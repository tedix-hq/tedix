CREATE TABLE "work_attempt_inspections" (
	"id" text PRIMARY KEY,
	"org_id" text NOT NULL,
	"work_item_id" text NOT NULL,
	"attempt_id" text NOT NULL,
	"executor_id" text NOT NULL,
	"executor_session_id" text,
	"external_session_key" text,
	"machine_name" text,
	"repository" text,
	"operation" text NOT NULL,
	"path" text,
	"status" text DEFAULT 'requested' NOT NULL,
	"result_json" jsonb,
	"client_request_id" text NOT NULL,
	"created_at" text NOT NULL,
	"claimed_at" text,
	"reported_at" text,
	"expires_at" text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX "uniq_work_attempt_inspection_request" ON "work_attempt_inspections" ("org_id","work_item_id","client_request_id");--> statement-breakpoint
CREATE INDEX "idx_work_attempt_inspection_attempt_status" ON "work_attempt_inspections" ("attempt_id","status");--> statement-breakpoint
ALTER TABLE "work_attempt_inspections" ADD CONSTRAINT "work_attempt_inspections_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "organizations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "work_attempt_inspections" ADD CONSTRAINT "fk_work_attempt_inspection_item_org" FOREIGN KEY ("org_id","work_item_id") REFERENCES "work_items"("org_id","id") ON DELETE CASCADE;