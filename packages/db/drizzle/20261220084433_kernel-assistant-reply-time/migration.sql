CREATE INDEX `idx_kernel_runtime_events_assistant_reply_time` ON `kernel_runtime_events` (`organization_id`,`run_id`,`conversation_id`,`message_id`,CASE WHEN "created_at" GLOB '*[0-9]*' THEN julianday("created_at") END,`created_at`,`id`) WHERE "kernel_runtime_events"."kind" = 'message.completed' AND CASE WHEN json_valid("kernel_runtime_events"."payload") THEN
		json_extract("kernel_runtime_events"."payload", '$.role') = 'assistant'
		AND json_type("kernel_runtime_events"."payload", '$.content') = 'text'
		AND trim(json_extract("kernel_runtime_events"."payload", '$.content'), char(32, 9, 10, 13)) <> ''
	END;