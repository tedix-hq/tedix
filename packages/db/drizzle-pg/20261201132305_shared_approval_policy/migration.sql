CREATE TABLE "os_approval_policy_revisions" (
	"organization_id" text PRIMARY KEY,
	"revision" bigint DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "runtime_approval_policy_decisions" (
	"id" text PRIMARY KEY,
	"organization_id" text NOT NULL,
	"approval_id" text NOT NULL,
	"policy_revision" bigint NOT NULL,
	"rule_id" text NOT NULL,
	"decider_type" text NOT NULL,
	"decider_id" text NOT NULL,
	"decided_at" text NOT NULL
);
--> statement-breakpoint
ALTER TABLE "os_approval_rules" ADD COLUMN "subject" text DEFAULT 'runtime' NOT NULL;--> statement-breakpoint
ALTER TABLE "os_approval_rules" ADD COLUMN "risk_level" text;--> statement-breakpoint
ALTER TABLE "os_approval_rules" ADD COLUMN "authority_key" text;--> statement-breakpoint
ALTER TABLE "os_approval_rules" ADD COLUMN "approver_type" text;--> statement-breakpoint
ALTER TABLE "os_approval_rules" ADD COLUMN "approver_id" text;--> statement-breakpoint
CREATE INDEX "runtime_approval_policy_decisions_subject_idx" ON "runtime_approval_policy_decisions" ("organization_id","approval_id","policy_revision");--> statement-breakpoint
ALTER TABLE "os_approval_policy_revisions" ADD CONSTRAINT "os_approval_policy_revisions_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "runtime_approval_policy_decisions" ADD CONSTRAINT "runtime_approval_policy_decisions_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE;