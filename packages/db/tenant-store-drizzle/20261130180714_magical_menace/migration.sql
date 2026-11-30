CREATE TABLE `os_workspace_skill_draft_grants` (
	`organization_id` text NOT NULL,
	`member_id` text NOT NULL,
	`workspace_id` text NOT NULL,
	`resource_id` text NOT NULL,
	`skill_id` text NOT NULL,
	`enabled` integer NOT NULL,
	`expires_at` text NOT NULL,
	`granted_by` text NOT NULL,
	`updated_at` text NOT NULL,
	CONSTRAINT `os_workspace_skill_draft_grants_pk` PRIMARY KEY(`organization_id`, `member_id`, `workspace_id`, `resource_id`)
);
--> statement-breakpoint
CREATE TABLE `os_workspace_skill_draft_proposals` (
	`id` text PRIMARY KEY,
	`organization_id` text NOT NULL,
	`member_id` text NOT NULL,
	`workspace_id` text NOT NULL,
	`resource_id` text NOT NULL,
	`skill_id` text NOT NULL,
	`source_revision` integer NOT NULL,
	`base_content` text NOT NULL,
	`base_files` text,
	`content` text NOT NULL,
	`files` text,
	`reason` text NOT NULL,
	`payload_digest` text NOT NULL,
	`status` text DEFAULT 'pending' NOT NULL,
	`withdrawn_at` text,
	`created_at` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `os_share_skill_read_grants` (
	`id` text PRIMARY KEY,
	`organization_id` text NOT NULL,
	`share_link_id` text NOT NULL,
	`workspace_id` text NOT NULL,
	`gadget_id` text NOT NULL,
	`revision_id` text NOT NULL,
	`resource_id` text NOT NULL,
	`provider_resource_id` text NOT NULL,
	`slot` text NOT NULL,
	`approved_by_user_id` text NOT NULL,
	`approved_at` text NOT NULL,
	`revoked_at` text
);
--> statement-breakpoint
CREATE INDEX `os_workspace_skill_draft_proposals_target_idx` ON `os_workspace_skill_draft_proposals` (`organization_id`,`workspace_id`,`resource_id`,`created_at`);--> statement-breakpoint
CREATE UNIQUE INDEX `os_share_skill_read_grants_slot_unique` ON `os_share_skill_read_grants` (`organization_id`,`share_link_id`,`revision_id`,`slot`);