-- tedix: destructive-reviewed Work-Item: d55e2d5e-f081-4f5c-a323-b4084ffb09de
-- Mirrors the core store: memberships no longer carry a sign-in subject. The
-- column was part of a UNIQUE constraint, so the table is made again under the
-- same name: triggers on other tables read it, and SQLite refuses a rename while
-- it is missing. No table references it; its six cache triggers follow below.
CREATE TABLE `__member_rows` AS SELECT `id`, `organization_id`, `user_id`, `email`, `name`, `avatar_url`, `kind`, `represented_user_id`, `role`, `custom_permissions`, `status`, `invited_at`, `invite_accepted_at`, `invited_by`, `last_active_at`, `created_at`, `updated_at` FROM `organization_members`;--> statement-breakpoint
DROP TABLE `organization_members`;--> statement-breakpoint
CREATE TABLE `organization_members` (
	`id` text PRIMARY KEY,
	`organization_id` text NOT NULL,
	`user_id` text,
	`email` text NOT NULL,
	`name` text,
	`avatar_url` text,
	`kind` text DEFAULT 'human' NOT NULL,
	`represented_user_id` text,
	`role` text DEFAULT 'member' NOT NULL,
	`custom_permissions` text,
	`status` text DEFAULT 'active',
	`invited_at` text,
	`invite_accepted_at` text,
	`invited_by` text,
	`last_active_at` text,
	`created_at` text DEFAULT (CURRENT_TIMESTAMP),
	`updated_at` text DEFAULT (CURRENT_TIMESTAMP),
	CONSTRAINT `fk_organization_members_organization_id_organizations_id_fk` FOREIGN KEY (`organization_id`) REFERENCES `organizations`(`id`) ON DELETE CASCADE
);--> statement-breakpoint
INSERT INTO `organization_members`(`id`, `organization_id`, `user_id`, `email`, `name`, `avatar_url`, `kind`, `represented_user_id`, `role`, `custom_permissions`, `status`, `invited_at`, `invite_accepted_at`, `invited_by`, `last_active_at`, `created_at`, `updated_at`) SELECT `id`, `organization_id`, `user_id`, `email`, `name`, `avatar_url`, `kind`, `represented_user_id`, `role`, `custom_permissions`, `status`, `invited_at`, `invite_accepted_at`, `invited_by`, `last_active_at`, `created_at`, `updated_at` FROM `__member_rows`;--> statement-breakpoint
DROP TABLE `__member_rows`;--> statement-breakpoint
CREATE UNIQUE INDEX `uniq_org_member_user` ON `organization_members` (`organization_id`,`user_id`) WHERE "organization_members"."user_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX `idx_org_members_canonical_user` ON `organization_members` (`user_id`);--> statement-breakpoint
CREATE INDEX `idx_org_members_email` ON `organization_members` (`email`);--> statement-breakpoint
CREATE INDEX `idx_org_members_status` ON `organization_members` (`status`);--> statement-breakpoint
CREATE INDEX `idx_org_members_role` ON `organization_members` (`role`);--> statement-breakpoint
CREATE INDEX `idx_principal_identity_subject` ON `principal_identities` (`subject`);--> statement-breakpoint
CREATE TRIGGER auth_context_cache_organization_members_insert
AFTER INSERT ON organization_members
BEGIN
  UPDATE auth_context_cache_state SET version = lower(hex(randomblob(16))) WHERE id = 1;
END;--> statement-breakpoint
CREATE TRIGGER auth_context_cache_organization_members_update
AFTER UPDATE OF organization_id, user_id, kind, role, status, custom_permissions, updated_at ON organization_members
BEGIN
  UPDATE auth_context_cache_state SET version = lower(hex(randomblob(16))) WHERE id = 1;
END;--> statement-breakpoint
CREATE TRIGGER auth_context_cache_organization_members_delete
AFTER DELETE ON organization_members
BEGIN
  UPDATE auth_context_cache_state SET version = lower(hex(randomblob(16))) WHERE id = 1;
END;--> statement-breakpoint
CREATE TRIGGER identity_routing_organization_members_insert AFTER INSERT ON organization_members
BEGIN
 UPDATE auth_context_cache_state SET version = lower(hex(randomblob(16))) WHERE id = 2;
END;--> statement-breakpoint
CREATE TRIGGER identity_routing_organization_members_update AFTER UPDATE ON organization_members
BEGIN
 UPDATE auth_context_cache_state SET version = lower(hex(randomblob(16))) WHERE id = 2;
END;--> statement-breakpoint
CREATE TRIGGER identity_routing_organization_members_delete AFTER DELETE ON organization_members
BEGIN
 UPDATE auth_context_cache_state SET version = lower(hex(randomblob(16))) WHERE id = 2;
END;
