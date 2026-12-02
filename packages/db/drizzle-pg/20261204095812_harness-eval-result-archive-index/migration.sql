ALTER TABLE "harness_eval_results" ADD COLUMN "archive_body_sha256" text;--> statement-breakpoint
ALTER TABLE "harness_eval_results" ADD COLUMN "archive_body_bytes" bigint;