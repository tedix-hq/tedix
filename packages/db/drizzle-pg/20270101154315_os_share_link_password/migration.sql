CREATE TABLE "os_share_password_attempts" (
	"id" text PRIMARY KEY,
	"share_link_id" text NOT NULL,
	"ip_hash" text NOT NULL,
	"created_at" text NOT NULL
);
--> statement-breakpoint
ALTER TABLE "os_share_links" ADD COLUMN "password_hash" text;--> statement-breakpoint
CREATE INDEX "os_share_password_attempts_link_created_idx" ON "os_share_password_attempts" ("share_link_id","created_at");--> statement-breakpoint
ALTER TABLE "os_share_password_attempts" ADD CONSTRAINT "os_share_password_attempts_share_link_id_os_share_links_id_fk" FOREIGN KEY ("share_link_id") REFERENCES "os_share_links"("id") ON DELETE CASCADE;