CREATE TABLE "billing_usage_reset_grants" (
	"id" text PRIMARY KEY,
	"organization_id" text NOT NULL,
	"granted_by" text NOT NULL,
	"granted_at" text NOT NULL,
	"expires_at" text NOT NULL,
	"reason" text,
	"used_at" text,
	"used_by" text,
	"reset_id" text
);
--> statement-breakpoint
CREATE INDEX "idx_billing_usage_reset_grants_org" ON "billing_usage_reset_grants" ("organization_id","expires_at");--> statement-breakpoint
ALTER TABLE "billing_usage_reset_grants" ADD CONSTRAINT "billing_usage_reset_grants_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE;