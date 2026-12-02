ALTER TABLE "trace_bundles" ADD COLUMN "archive_body_sha256" text;--> statement-breakpoint
ALTER TABLE "trace_bundles" ADD COLUMN "archive_body_bytes" bigint;