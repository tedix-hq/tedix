DROP INDEX "idx_tedi_artifacts_org";--> statement-breakpoint
CREATE INDEX "idx_tedi_artifacts_org" ON "tedi_artifacts" ("organization_id","size_bytes");--> statement-breakpoint
CREATE INDEX "idx_skill_run_artifacts_run_size" ON "skill_run_artifacts" ("run_id","size_bytes");--> statement-breakpoint
CREATE INDEX "idx_skill_runs_org_id" ON "skill_runs" ("organization_id","id");--> statement-breakpoint
CREATE INDEX "idx_runtime_submissions_org_source_created" ON "runtime_submissions" ("organization_id","source_kind","created_at");