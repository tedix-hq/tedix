CREATE INDEX "idx_kernel_runtime_events_assistant_reply_time" ON "kernel_runtime_events" ("organization_id", "run_id", "conversation_id", "message_id", CASE WHEN "created_at" GLOB '*[0-9]*' THEN julianday("created_at") END, "created_at", "id") WHERE "kind" = 'message.completed' AND CASE WHEN json_valid("payload") THEN
		json_extract("payload", '$.role') = 'assistant'
		AND json_type("payload", '$.content') = 'text'
		AND trim(json_extract("payload", '$.content'), char(32, 9, 10, 13)) <> ''
	END;
