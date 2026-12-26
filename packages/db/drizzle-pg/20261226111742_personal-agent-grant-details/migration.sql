ALTER TABLE "personal_agent_refresh_grants" ADD COLUMN "user_id" text;--> statement-breakpoint
ALTER TABLE "personal_agent_refresh_grants" ADD COLUMN "client_id" text;--> statement-breakpoint
ALTER TABLE "personal_agent_refresh_grants" ADD COLUMN "client_name" text;--> statement-breakpoint
ALTER TABLE "personal_agent_refresh_grants" ADD COLUMN "scope" text;--> statement-breakpoint
ALTER TABLE "personal_agent_refresh_grants" ADD COLUMN "last_used_at" bigint;--> statement-breakpoint
CREATE INDEX "personal_agent_refresh_grants_user" ON "personal_agent_refresh_grants" ("user_id");