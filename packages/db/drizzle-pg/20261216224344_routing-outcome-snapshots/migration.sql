CREATE TABLE "routing_outcome_snapshots" (
	"organization_id" text,
	"scope_key" text,
	"summary" jsonb,
	"source_finished_at" text,
	"computed_at" text,
	"refreshing_until" text,
	CONSTRAINT "routing_outcome_snapshots_pkey" PRIMARY KEY("organization_id","scope_key")
);
--> statement-breakpoint
ALTER TABLE "routing_outcome_snapshots" ADD CONSTRAINT "routing_outcome_snapshots_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE;