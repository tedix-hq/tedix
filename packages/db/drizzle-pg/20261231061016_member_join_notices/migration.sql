CREATE TABLE "member_join_notices" (
	"id" text PRIMARY KEY,
	"organization_id" text NOT NULL,
	"inviter_id" text NOT NULL,
	"member_name" text NOT NULL,
	"joined_at" text NOT NULL
);
--> statement-breakpoint
CREATE INDEX "idx_member_join_notices_reader" ON "member_join_notices" ("organization_id","inviter_id","joined_at");--> statement-breakpoint
ALTER TABLE "member_join_notices" ADD CONSTRAINT "member_join_notices_organization_id_organizations_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE;