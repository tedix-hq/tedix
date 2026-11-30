CREATE TABLE `workspace_deletion_receipts` (
	`organization_id` text NOT NULL,
	`workspace_id` text NOT NULL,
	`operation_id` text NOT NULL,
	`completed_at` text NOT NULL,
	CONSTRAINT `workspace_deletion_receipts_pk` PRIMARY KEY(`organization_id`, `workspace_id`)
);
