CREATE INDEX CONCURRENTLY "idx_tedi_runtime_events_conversation_kind_cursor" ON "tedi_runtime_events" ("tedi_id", "conversation_id", "kind", "created_at", "id");
