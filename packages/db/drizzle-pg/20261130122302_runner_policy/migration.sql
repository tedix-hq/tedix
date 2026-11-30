CREATE TABLE "runner_policy_revisions" (
	"organization_id" text,
	"revision" integer,
	"policy" jsonb NOT NULL,
	"updated_at" text NOT NULL,
	"updated_by" text NOT NULL,
	CONSTRAINT "runner_policy_revisions_pkey" PRIMARY KEY("organization_id","revision")
);
--> statement-breakpoint
ALTER TABLE "runner_policy_revisions" ADD CONSTRAINT "runner_policy_revisions_organization_id_organizations_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE;