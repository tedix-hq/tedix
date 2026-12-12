CREATE TABLE `tedi_memory_documents` (
	`id` text PRIMARY KEY,
	`organization_id` text NOT NULL,
	`tedi_id` text NOT NULL,
	`kind` text NOT NULL,
	`name` text NOT NULL,
	`version` integer NOT NULL,
	`sections` text,
	`description` text,
	`content` text,
	`removed` integer DEFAULT false NOT NULL,
	`char_count` integer NOT NULL,
	`author_type` text NOT NULL,
	`author_id` text NOT NULL,
	`change_summary` text NOT NULL,
	`created_at` text DEFAULT (CURRENT_TIMESTAMP) NOT NULL,
	`revision` text
);
--> statement-breakpoint
CREATE TABLE `tedi_memory_owner_state` (
	`slot` integer PRIMARY KEY,
	`state` text NOT NULL,
	`updated_at` text NOT NULL,
	CONSTRAINT "tedi_memory_owner_state_single_row" CHECK("slot" = 1),
	CONSTRAINT "tedi_memory_owner_state_value" CHECK("state" IN ('importing','owner','released'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `uq_tedi_memory_documents_version` ON `tedi_memory_documents` (`organization_id`,`tedi_id`,`kind`,`name`,`version`);--> statement-breakpoint
CREATE INDEX `idx_tedi_memory_documents_tedi` ON `tedi_memory_documents` (`tedi_id`);