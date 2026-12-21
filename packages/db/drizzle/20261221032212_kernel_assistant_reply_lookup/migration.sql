ALTER TABLE `kernel_runtime_events` ADD `assistant_reply_julian` real GENERATED ALWAYS AS (CASE WHEN "kind" = 'message.completed' AND CASE WHEN json_valid("payload") THEN
		json_extract("payload", '$.role') = 'assistant'
		AND json_type("payload", '$.content') = 'text'
		AND trim(json_extract("payload", '$.content'), char(32, 9, 10, 13)) <> ''
	END
				THEN CASE WHEN "created_at" GLOB '*[0-9]*' THEN julianday("created_at") END END) VIRTUAL;--> statement-breakpoint
CREATE INDEX `idx_kernel_runtime_events_assistant_reply_lookup` ON `kernel_runtime_events` (`organization_id`,`run_id`,`conversation_id`,`message_id`,`assistant_reply_julian`,`created_at`,`id`) WHERE "kernel_runtime_events"."assistant_reply_julian" IS NOT NULL;