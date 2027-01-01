ALTER TABLE "organization_members" ADD COLUMN "away_from" text;--> statement-breakpoint
ALTER TABLE "organization_members" ADD COLUMN "away_until" text;--> statement-breakpoint
ALTER TABLE "organization_members" ADD COLUMN "cover_user_id" text;--> statement-breakpoint
CREATE INDEX "idx_org_members_cover" ON "organization_members" ("organization_id","cover_user_id") WHERE "cover_user_id" IS NOT NULL;