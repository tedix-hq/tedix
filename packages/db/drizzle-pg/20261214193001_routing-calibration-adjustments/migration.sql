CREATE TABLE "routing_calibration_adjustments" (
	"id" text PRIMARY KEY,
	"organization_id" text NOT NULL,
	"route" text NOT NULL,
	"work_kind" text NOT NULL,
	"action" text NOT NULL,
	"success_offset" double precision NOT NULL,
	"previous_success_offset" double precision NOT NULL,
	"sample_count" bigint NOT NULL,
	"mean_estimate" double precision,
	"actual_rate" double precision,
	"reason" text NOT NULL,
	"created_at" text NOT NULL
);
--> statement-breakpoint
CREATE INDEX "routing_calibration_adjustments_key_idx" ON "routing_calibration_adjustments" ("organization_id","work_kind","route","created_at");--> statement-breakpoint
ALTER TABLE "routing_calibration_adjustments" ADD CONSTRAINT "routing_calibration_adjustments_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE;