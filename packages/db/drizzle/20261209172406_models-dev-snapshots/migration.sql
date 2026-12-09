CREATE TABLE `models_dev_models` (
	`version` integer NOT NULL,
	`provider` text NOT NULL,
	`model_id` text NOT NULL,
	`name` text NOT NULL,
	`context_tokens` integer,
	`output_tokens` integer,
	`image_input` integer DEFAULT false NOT NULL,
	`reasoning` integer DEFAULT false NOT NULL,
	`reasoning_efforts` text,
	`input_microusd_per_million` integer,
	`output_microusd_per_million` integer,
	`cache_read_microusd_per_million` integer,
	`cache_write_microusd_per_million` integer,
	CONSTRAINT `pk_models_dev_models` PRIMARY KEY(`version`, `provider`, `model_id`)
);
--> statement-breakpoint
CREATE TABLE `models_dev_snapshots` (
	`version` integer PRIMARY KEY,
	`fetched_at` text NOT NULL,
	`source_digest` text NOT NULL,
	`model_count` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `idx_models_dev_models_provider` ON `models_dev_models` (`version`,`provider`);