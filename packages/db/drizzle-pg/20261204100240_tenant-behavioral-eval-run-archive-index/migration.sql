ALTER TABLE "tenant_behavioral_eval_runs" ADD COLUMN "archive_body_sha256" text;--> statement-breakpoint
ALTER TABLE "tenant_behavioral_eval_runs" ADD COLUMN "archive_body_bytes" bigint;