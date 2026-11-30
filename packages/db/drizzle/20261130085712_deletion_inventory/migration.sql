CREATE TABLE `deletion_inventory_sources` (
	`organization_id` text NOT NULL,
	`owner_kind` text NOT NULL,
	`owner_id` text NOT NULL,
	`operation_id` text NOT NULL,
	`version` integer NOT NULL,
	`source` text NOT NULL,
	`status` text NOT NULL,
	`result` text NOT NULL,
	CONSTRAINT `deletion_inventory_sources_pk` PRIMARY KEY(`organization_id`, `owner_kind`, `owner_id`, `operation_id`, `version`, `source`)
);
