CREATE TABLE `routing_outcome_snapshots` (
	`organization_id` text NOT NULL,
	`scope_key` text NOT NULL,
	`summary` text,
	`source_finished_at` text,
	`computed_at` text,
	`refreshing_until` text,
	CONSTRAINT `routing_outcome_snapshots_pk` PRIMARY KEY(`organization_id`, `scope_key`),
	CONSTRAINT `fk_routing_outcome_snapshots_organization_id_organizations_id_fk` FOREIGN KEY (`organization_id`) REFERENCES `organizations`(`id`) ON DELETE CASCADE
);
