CREATE TABLE `consumed_refresh_fingerprints` (
	`fingerprint` text PRIMARY KEY,
	`consumed_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `consumed_refresh_fingerprints_at` ON `consumed_refresh_fingerprints` (`consumed_at`);