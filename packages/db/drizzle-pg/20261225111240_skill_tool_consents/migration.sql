CREATE TABLE "skill_tool_consents" (
	"id" text PRIMARY KEY,
	"organization_id" text NOT NULL,
	"skill_id" text NOT NULL,
	"skill_revision" bigint NOT NULL,
	"tedi_id" text NOT NULL,
	"workflow_sha256" text NOT NULL,
	"app_slug" text NOT NULL,
	"tool_id" text NOT NULL,
	"namespace" text NOT NULL,
	"method" text NOT NULL,
	"mount_digest" text NOT NULL,
	"account_revision_digest" text NOT NULL,
	"consented_by" text NOT NULL,
	"consented_at" text NOT NULL,
	"expires_at" text NOT NULL,
	"revoked_at" text
);
--> statement-breakpoint
CREATE INDEX "idx_skill_tool_consents_scope" ON "skill_tool_consents" ("organization_id","skill_id","tedi_id","app_slug","tool_id");--> statement-breakpoint
ALTER TABLE "skill_tool_consents" ADD CONSTRAINT "skill_tool_consents_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "skill_tool_consents" ADD CONSTRAINT "skill_tool_consents_skill_id_skill_entries_id_fk" FOREIGN KEY ("skill_id") REFERENCES "skill_entries"("id") ON DELETE CASCADE;