CREATE TABLE "member_removal_records" (
	"id" text PRIMARY KEY,
	"organization_id" text NOT NULL,
	"member_id" text NOT NULL,
	"name" text,
	"email" text NOT NULL,
	"role" text,
	"removed_at" text NOT NULL,
	"removed_by" text NOT NULL,
	"removed_by_id" text NOT NULL,
	"items" jsonb
);
--> statement-breakpoint
CREATE INDEX "idx_member_removal_records_org_date" ON "member_removal_records" ("organization_id","removed_at","id");--> statement-breakpoint
ALTER TABLE "member_removal_records" ADD CONSTRAINT "member_removal_records_organization_id_organizations_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE;