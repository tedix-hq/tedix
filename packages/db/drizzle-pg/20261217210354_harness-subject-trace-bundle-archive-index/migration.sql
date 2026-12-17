ALTER TABLE "harness_subject_trace_bundles" ADD COLUMN "archive_body_sha256" text;--> statement-breakpoint
ALTER TABLE "harness_subject_trace_bundles" ADD COLUMN "archive_body_bytes" bigint;