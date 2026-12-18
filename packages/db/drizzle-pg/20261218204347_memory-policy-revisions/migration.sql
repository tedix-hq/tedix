CREATE TABLE "memory_policy_revisions" (
	"id" text PRIMARY KEY,
	"organization_id" text NOT NULL,
	"scope_kind" text NOT NULL,
	"scope_id" text NOT NULL,
	"revision" bigint NOT NULL,
	"overrides" jsonb NOT NULL,
	"change_summary" text,
	"rollback_of_revision_id" text,
	"created_by" text NOT NULL,
	"created_at" text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX "memory_policy_revisions_scope_revision_unique" ON "memory_policy_revisions" ("organization_id","scope_kind","scope_id","revision");--> statement-breakpoint
CREATE INDEX "memory_policy_revisions_org_idx" ON "memory_policy_revisions" ("organization_id");--> statement-breakpoint
ALTER TABLE "memory_policy_revisions" ADD CONSTRAINT "memory_policy_revisions_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE;