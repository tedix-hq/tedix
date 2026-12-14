CREATE TABLE `machine_devices` (
	`id` text PRIMARY KEY,
	`org_id` text NOT NULL,
	`name` text NOT NULL,
	`name_key` text NOT NULL,
	`key_hash` text NOT NULL,
	`owner_account` text NOT NULL,
	`linked_by_user_id` text NOT NULL,
	`linked_by_name` text,
	`linked_at` text NOT NULL,
	`last_seen_at` text,
	`revoked_at` text,
	`revoked_by_user_id` text,
	CONSTRAINT `fk_machine_devices_org_id_organizations_id_fk` FOREIGN KEY (`org_id`) REFERENCES `organizations`(`id`) ON DELETE CASCADE,
	CONSTRAINT "chk_machine_devices_strings" CHECK(length("name") BETWEEN 1 AND 100
				AND length("key_hash") = 64
				AND ("linked_by_name" IS NULL OR length("linked_by_name") <= 200))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `uq_machine_devices_active_name` ON `machine_devices` (`org_id`,`name_key`) WHERE revoked_at IS NULL;--> statement-breakpoint
CREATE INDEX `idx_machine_devices_org` ON `machine_devices` (`org_id`,`linked_at`);