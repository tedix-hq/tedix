ALTER TABLE "competency_observations" ALTER COLUMN "evaluator_type" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "competency_observations" ALTER COLUMN "evaluator_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "policy_packs" ALTER COLUMN "published_at" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "runtime_profiles" ALTER COLUMN "published_at" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "workspace_template_sets" ALTER COLUMN "published_at" SET NOT NULL;