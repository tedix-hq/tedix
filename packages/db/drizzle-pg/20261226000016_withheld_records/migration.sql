CREATE TABLE "withheld_records" (
	"id" text PRIMARY KEY,
	"organization_id" text NOT NULL,
	"tedi_id" text,
	"conversation_id" text,
	"run_id" text,
	"source" text NOT NULL,
	"source_key" text NOT NULL,
	"record" jsonb NOT NULL,
	"source_created_at" text NOT NULL,
	"withheld_at" text NOT NULL
);
--> statement-breakpoint
CREATE INDEX "idx_withheld_records_org" ON "withheld_records" ("organization_id");--> statement-breakpoint
CREATE INDEX "idx_withheld_records_source" ON "withheld_records" ("source","id");--> statement-breakpoint
CREATE INDEX "idx_withheld_records_run" ON "withheld_records" ("run_id");--> statement-breakpoint
ALTER TABLE "withheld_records" ADD CONSTRAINT "withheld_records_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE;