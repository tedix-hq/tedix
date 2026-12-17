ALTER TABLE "learning_improvement_proposals" DROP COLUMN "certification_evidence_refs";--> statement-breakpoint
ALTER TABLE "harness_eval_results" ALTER COLUMN "org_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "harness_eval_runs" ALTER COLUMN "org_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "harness_versions" ALTER COLUMN "org_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "tenant_bundles" ALTER COLUMN "deployed_at" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "trace_bundles" ALTER COLUMN "org_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "users" ALTER COLUMN "updated_at" SET NOT NULL;