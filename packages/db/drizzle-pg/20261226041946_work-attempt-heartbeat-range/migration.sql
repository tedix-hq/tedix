CREATE INDEX CONCURRENTLY "idx_work_attempt_org_heartbeat" ON "work_attempts" ("org_id","heartbeat_at");
