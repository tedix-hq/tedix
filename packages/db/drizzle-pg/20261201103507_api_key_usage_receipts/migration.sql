CREATE TABLE "api_key_usage_receipts" (
	"id" text PRIMARY KEY,
	"batch_id" text NOT NULL,
	"observed_at" text NOT NULL
);
--> statement-breakpoint
CREATE INDEX "idx_api_key_usage_receipts_batch" ON "api_key_usage_receipts" ("batch_id");--> statement-breakpoint
CREATE INDEX "idx_api_key_usage_receipts_observed_at" ON "api_key_usage_receipts" ("observed_at");