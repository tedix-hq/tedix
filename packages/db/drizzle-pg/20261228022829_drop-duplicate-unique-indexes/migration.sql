-- Drops nine plain indexes that repeat a valid unique index of the same table
-- exactly (Work 9c979e48). The unique index stays and serves the same reads.
-- Each concurrent drop runs separately, so writes continue. IF EXISTS allows a
-- partial retry.
--
-- To undo, add a new migration with these statements, one per chunk:
--   CREATE INDEX CONCURRENTLY "idx_runtime_submission_attempts_submission" ON "public"."runtime_submission_attempts" USING btree ("submission_id","attempt_no");
--   CREATE INDEX CONCURRENTLY "app_catalog_slug_idx" ON "catalog"."app_catalog" USING btree ("slug");
--   CREATE INDEX CONCURRENTLY "idx_api_key_hash" ON "public"."api_keys" USING btree ("key_hash");
--   CREATE INDEX CONCURRENTLY "idx_app_domain" ON "public"."apps" USING btree ("custom_mcp_domain");
--   CREATE INDEX CONCURRENTLY "idx_mcp_tasks_task_id" ON "public"."mcp_tasks" USING btree ("task_id");
--   CREATE INDEX CONCURRENTLY "idx_org_descope" ON "public"."organizations" USING btree ("descope_tenant_id");
--   CREATE INDEX CONCURRENTLY "idx_org_slug" ON "public"."organizations" USING btree ("slug");
--   CREATE INDEX CONCURRENTLY "idx_tedis_slug" ON "public"."tedis" USING btree ("slug");
--   CREATE INDEX CONCURRENTLY "idx_users_email" ON "public"."users" USING btree ("email");
DROP INDEX CONCURRENTLY IF EXISTS "public"."idx_runtime_submission_attempts_submission";
--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "catalog"."app_catalog_slug_idx";
--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "public"."idx_api_key_hash";
--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "public"."idx_app_domain";
--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "public"."idx_mcp_tasks_task_id";
--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "public"."idx_org_descope";
--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "public"."idx_org_slug";
--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "public"."idx_tedis_slug";
--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "public"."idx_users_email";
