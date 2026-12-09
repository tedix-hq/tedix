ALTER TABLE `provider_event_subscriptions` ADD `wake_conversation_id` text;--> statement-breakpoint
ALTER TABLE `provider_event_subscriptions` ADD `wake_once` integer DEFAULT false NOT NULL;