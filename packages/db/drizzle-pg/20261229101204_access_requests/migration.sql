CREATE TABLE "os_access_requests" (
	"id" text PRIMARY KEY,
	"organization_id" text NOT NULL,
	"resource_type" text NOT NULL,
	"resource_id" text NOT NULL,
	"role" text,
	"requester_user_id" text NOT NULL,
	"decider_user_id" text NOT NULL,
	"status" text DEFAULT 'open' NOT NULL,
	"created_at" text NOT NULL,
	"answered_at" text,
	"unread" boolean DEFAULT false NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX "os_access_requests_open_unique" ON "os_access_requests" ("organization_id","resource_type","resource_id","requester_user_id") WHERE "status" = 'open';--> statement-breakpoint
CREATE INDEX "os_access_requests_open_idx" ON "os_access_requests" ("organization_id","created_at" DESC NULLS LAST) WHERE "status" = 'open';--> statement-breakpoint
CREATE INDEX "os_access_requests_unread_idx" ON "os_access_requests" ("organization_id","requester_user_id") WHERE "unread";--> statement-breakpoint
ALTER TABLE "os_access_requests" ADD CONSTRAINT "os_access_requests_organization_id_organizations_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE;