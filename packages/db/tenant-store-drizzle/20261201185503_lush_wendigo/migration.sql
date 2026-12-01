CREATE TABLE `graph_projection_consumers` (
	`organization_id` text PRIMARY KEY,
	`last_projected_sequence` integer DEFAULT 0 NOT NULL,
	`lease_token` text,
	`lease_until` text,
	`last_success_at` text,
	`last_error` text,
	`updated_at` text DEFAULT (CURRENT_TIMESTAMP) NOT NULL
);
--> statement-breakpoint
CREATE INDEX `idx_graph_projection_consumers_lease` ON `graph_projection_consumers` (`lease_until`);