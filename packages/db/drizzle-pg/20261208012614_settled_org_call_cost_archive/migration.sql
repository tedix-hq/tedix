CREATE TABLE "billing_call_cost_archive_outbox" (
	"call_id" text PRIMARY KEY,
	"organization_id" text NOT NULL
);
--> statement-breakpoint
CREATE INDEX "idx_billing_call_cost_archive_org_call" ON "billing_call_cost_archive_outbox" ("organization_id","call_id");--> statement-breakpoint
ALTER TABLE "billing_call_cost_archive_outbox" ADD CONSTRAINT "billing_call_cost_archive_outbox_call_id_tedi_call_costs_id_fk" FOREIGN KEY ("call_id") REFERENCES "tedi_call_costs"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "billing_call_cost_archive_outbox" ADD CONSTRAINT "billing_call_cost_archive_outbox_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE;