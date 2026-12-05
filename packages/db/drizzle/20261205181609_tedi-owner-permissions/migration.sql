CREATE TABLE `tedi_owner_permissions` (
	`id` text PRIMARY KEY,
	`organization_id` text NOT NULL,
	`tedi_id` text NOT NULL,
	`activity_id` text NOT NULL,
	`setting` text NOT NULL,
	`revision` integer DEFAULT 1 NOT NULL,
	`set_by_user_id` text NOT NULL,
	`created_at` text DEFAULT (CURRENT_TIMESTAMP) NOT NULL,
	`updated_at` text DEFAULT (CURRENT_TIMESTAMP) NOT NULL,
	CONSTRAINT `fk_tedi_owner_permissions_organization_id_organizations_id_fk` FOREIGN KEY (`organization_id`) REFERENCES `organizations`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_tedi_owner_permissions_tedi_id_tedis_id_fk` FOREIGN KEY (`tedi_id`) REFERENCES `tedis`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_tedi_owner_permissions_activity_id_entrustable_activities_id_fk` FOREIGN KEY (`activity_id`) REFERENCES `entrustable_activities`(`id`) ON DELETE RESTRICT,
	CONSTRAINT "chk_tedi_owner_permission_setting" CHECK("setting" IN ('granted', 'removed')),
	CONSTRAINT "chk_tedi_owner_permission_revision" CHECK("revision" > 0)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `uniq_tedi_owner_permission_activity` ON `tedi_owner_permissions` (`tedi_id`,`activity_id`);--> statement-breakpoint
CREATE INDEX `idx_tedi_owner_permission_org` ON `tedi_owner_permissions` (`organization_id`,`tedi_id`);