CREATE TABLE "models_dev_models" (
	"version" bigint,
	"provider" text,
	"model_id" text,
	"name" text NOT NULL,
	"context_tokens" bigint,
	"output_tokens" bigint,
	"image_input" boolean DEFAULT false NOT NULL,
	"reasoning" boolean DEFAULT false NOT NULL,
	"reasoning_efforts" text,
	"input_microusd_per_million" bigint,
	"output_microusd_per_million" bigint,
	"cache_read_microusd_per_million" bigint,
	"cache_write_microusd_per_million" bigint,
	CONSTRAINT "models_dev_models_pkey" PRIMARY KEY("version","provider","model_id")
);
--> statement-breakpoint
CREATE TABLE "models_dev_snapshots" (
	"version" bigint PRIMARY KEY,
	"fetched_at" text NOT NULL,
	"source_digest" text NOT NULL,
	"model_count" bigint NOT NULL
);
--> statement-breakpoint
CREATE INDEX "idx_models_dev_models_provider" ON "models_dev_models" ("version","provider");