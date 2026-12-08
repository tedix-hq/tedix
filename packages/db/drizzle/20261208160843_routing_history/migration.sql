ALTER TABLE `routing_decisions` ADD `decider` text;--> statement-breakpoint
ALTER TABLE `routing_decisions` ADD `work_version` integer;--> statement-breakpoint
ALTER TABLE `routing_decisions` ADD `detail` text;--> statement-breakpoint
ALTER TABLE `routing_decisions` ADD `fingerprint` text;--> statement-breakpoint
CREATE INDEX `routing_decisions_item_created_idx` ON `routing_decisions` (`organization_id`,`work_item_id`,`created_at`,`id`);