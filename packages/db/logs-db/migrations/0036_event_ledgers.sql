-- Logs database schema, rendered by scripts/logs-db-schema.ts.
-- Log tables without foreign keys, plus logs-local metadata.
CREATE TABLE "external_agent_workload_token_uses" (
	"id" text PRIMARY KEY,
	"organization_id" text NOT NULL,
	"principal_id" text NOT NULL,
	"issuer" text NOT NULL,
	"subject" text NOT NULL,
	"audience" text NOT NULL,
	"jti" text NOT NULL,
	"external_session_key" text NOT NULL,
	"token_issued_at" text NOT NULL,
	"token_expires_at" text NOT NULL,
	"consumed_at" text NOT NULL
);
CREATE UNIQUE INDEX "uniq_external_agent_workload_issuer_jti" ON "external_agent_workload_token_uses" ("issuer", "jti");
CREATE INDEX "idx_external_agent_workload_principal" ON "external_agent_workload_token_uses" ("organization_id", "principal_id", "consumed_at");
CREATE INDEX "idx_event_ledger_workload_token_uses_org_age" ON "external_agent_workload_token_uses" ("organization_id", "token_expires_at", "id");

-- Logs database schema, rendered by scripts/logs-db-schema.ts.
-- Log tables without foreign keys, plus logs-local metadata.
CREATE TABLE "machine_provider_probe_results" (
	"id" text PRIMARY KEY,
	"organization_id" text NOT NULL,
	"principal_id" text NOT NULL,
	"session_id" text NOT NULL,
	"client_record_id" text NOT NULL,
	"client_id" text NOT NULL,
	"mcp_server_id" text NOT NULL,
	"profile_id" text NOT NULL,
	"profile_digest" text NOT NULL,
	"args_digest" text NOT NULL,
	"account_revision_digest" text NOT NULL,
	"expires_at" text NOT NULL
);
CREATE INDEX "machine_provider_probe_results_org_idx" ON "machine_provider_probe_results" ("organization_id", "expires_at");
CREATE INDEX "idx_event_ledger_machine_probe_results_org_age" ON "machine_provider_probe_results" ("organization_id", "expires_at", "id");

-- Logs database schema, rendered by scripts/logs-db-schema.ts.
-- Log tables without foreign keys, plus logs-local metadata.
CREATE TABLE "provider_probe_receipts" (
	"id" text PRIMARY KEY,
	"organization_id" text NOT NULL,
	"actor_user_id" text NOT NULL,
	"profile_id" text NOT NULL,
	"profile_digest" text NOT NULL,
	"args_digest" text NOT NULL,
	"expires_at" text NOT NULL
);
CREATE INDEX "provider_probe_receipts_org_idx" ON "provider_probe_receipts" ("organization_id", "expires_at");
CREATE INDEX "idx_event_ledger_probe_receipts_org_age" ON "provider_probe_receipts" ("organization_id", "expires_at", "id");

-- Logs database schema, rendered by scripts/logs-db-schema.ts.
-- Log tables without foreign keys, plus logs-local metadata.
CREATE TABLE "provider_probe_results" (
	"id" text PRIMARY KEY,
	"organization_id" text NOT NULL,
	"actor_user_id" text NOT NULL,
	"profile_id" text NOT NULL,
	"profile_digest" text NOT NULL,
	"args_digest" text NOT NULL,
	"account_revision_digest" text NOT NULL,
	"expires_at" text NOT NULL
);
CREATE INDEX "provider_probe_results_org_idx" ON "provider_probe_results" ("organization_id", "expires_at");
CREATE INDEX "idx_event_ledger_probe_results_org_age" ON "provider_probe_results" ("organization_id", "expires_at", "id");

-- Logs database schema, rendered by scripts/logs-db-schema.ts.
-- Log tables without foreign keys, plus logs-local metadata.
CREATE TABLE "provider_event_deliveries" (
	"id" text PRIMARY KEY,
	"organization_id" text NOT NULL,
	"subscription_id" text NOT NULL,
	"status" text NOT NULL,
	"attempts" integer NOT NULL DEFAULT 0,
	"payload" text,
	"lease_until" text,
	"created_at" text NOT NULL,
	"sent_at" text
);
CREATE INDEX "provider_event_deliveries_pending_idx" ON "provider_event_deliveries" ("status", "created_at");
CREATE INDEX "idx_event_ledger_event_deliveries_org_age" ON "provider_event_deliveries" ("organization_id", "created_at", "id");

-- Logs database schema, rendered by scripts/logs-db-schema.ts.
-- Log tables without foreign keys, plus logs-local metadata.
CREATE TABLE "skill_usage_events" (
	"id" text PRIMARY KEY,
	"organization_id" text NOT NULL,
	"tedi_id" text,
	"skill_id" text NOT NULL,
	"run_id" text NOT NULL,
	"execution_epoch" integer NOT NULL DEFAULT 0,
	"source" text NOT NULL,
	"outcome" text NOT NULL,
	"error" text,
	"started_at" text,
	"finished_at" text,
	"duration_ms" integer,
	"created_at" text
);
CREATE UNIQUE INDEX "uniq_skill_usage_events_run" ON "skill_usage_events" ("run_id", "execution_epoch");
CREATE INDEX "idx_skill_usage_events_skill_outcome" ON "skill_usage_events" ("skill_id", "outcome");
CREATE INDEX "idx_skill_usage_events_tedi_created" ON "skill_usage_events" ("tedi_id", "created_at");
CREATE INDEX "idx_skill_usage_events_org_created" ON "skill_usage_events" ("organization_id", "created_at");
CREATE INDEX "idx_skill_usage_events_created" ON "skill_usage_events" ("created_at");
CREATE INDEX "idx_event_ledger_skill_usage_org_age" ON "skill_usage_events" ("organization_id", "created_at", "id");

-- Logs database schema, rendered by scripts/logs-db-schema.ts.
-- Log tables without foreign keys, plus logs-local metadata.
CREATE TABLE "tedi_artifact_contribution_receipts" (
	"id" text PRIMARY KEY,
	"organization_id" text NOT NULL,
	"tedi_id" text NOT NULL,
	"artifact_id" text NOT NULL,
	"producer_runtime_event_id" text NOT NULL,
	"conversation_id" text NOT NULL,
	"run_id" text NOT NULL,
	"content_digest" text NOT NULL,
	"observation_digest" text NOT NULL,
	"observations" text NOT NULL,
	"completeness" text NOT NULL,
	"created_at" text NOT NULL
);
CREATE UNIQUE INDEX "uniq_tedi_artifact_contribution_receipts_artifact" ON "tedi_artifact_contribution_receipts" ("artifact_id");
CREATE INDEX "idx_tedi_artifact_contribution_receipts_tedi_created" ON "tedi_artifact_contribution_receipts" ("organization_id", "tedi_id", "created_at");
CREATE INDEX "idx_event_ledger_contribution_receipts_org_age" ON "tedi_artifact_contribution_receipts" ("organization_id", "created_at", "id");

-- Logs database schema, rendered by scripts/logs-db-schema.ts.
-- Log tables without foreign keys, plus logs-local metadata.
CREATE TABLE "tedi_cron_executions" (
	"id" text PRIMARY KEY,
	"tedi_id" text NOT NULL,
	"org_id" text NOT NULL,
	"cron_name" text NOT NULL,
	"fire_key" text NOT NULL,
	"run_id" text,
	"status" text NOT NULL DEFAULT 'running',
	"started_at" text NOT NULL,
	"finished_at" text,
	"transitions" text,
	"error" text,
	"created_at" text NOT NULL
);
CREATE UNIQUE INDEX "idx_tedi_cron_executions_fire" ON "tedi_cron_executions" ("tedi_id", "fire_key");
CREATE INDEX "idx_tedi_cron_executions_name_started" ON "tedi_cron_executions" ("tedi_id", "cron_name", "started_at");
CREATE INDEX "idx_tedi_cron_executions_org_started" ON "tedi_cron_executions" ("org_id", "started_at");
CREATE INDEX "idx_tedi_cron_executions_created" ON "tedi_cron_executions" ("created_at");
CREATE INDEX "idx_event_ledger_cron_executions_org_age" ON "tedi_cron_executions" ("org_id", "started_at", "id");

-- Logs database schema, rendered by scripts/logs-db-schema.ts.
-- Log tables without foreign keys, plus logs-local metadata.
CREATE TABLE "tedi_email_events" (
	"id" text PRIMARY KEY,
	"message_id" text,
	"thread_id" text,
	"organization_id" text NOT NULL,
	"tedi_id" text NOT NULL,
	"event_type" text NOT NULL,
	"provider" text,
	"payload_json" text,
	"created_at" text
);
CREATE INDEX "idx_tedi_email_events_message" ON "tedi_email_events" ("message_id");
CREATE INDEX "idx_tedi_email_events_thread" ON "tedi_email_events" ("thread_id");
CREATE INDEX "idx_tedi_email_events_tedi_created" ON "tedi_email_events" ("tedi_id", "created_at");
CREATE INDEX "idx_event_ledger_email_events_org_age" ON "tedi_email_events" ("organization_id", "created_at", "id");

CREATE TRIGGER "external_agent_workload_token_uses_organization_purge_insert" BEFORE INSERT ON "external_agent_workload_token_uses" WHEN EXISTS (SELECT 1 FROM log_deletion_fences WHERE organization_id = NEW.organization_id) BEGIN SELECT RAISE(ABORT, 'Organization log storage has been purged'); END;
CREATE TRIGGER "external_agent_workload_token_uses_organization_purge_update" BEFORE UPDATE ON "external_agent_workload_token_uses" WHEN EXISTS (SELECT 1 FROM log_deletion_fences WHERE organization_id = NEW.organization_id) BEGIN SELECT RAISE(ABORT, 'Organization log storage has been purged'); END;
CREATE TRIGGER "machine_provider_probe_results_organization_purge_insert" BEFORE INSERT ON "machine_provider_probe_results" WHEN EXISTS (SELECT 1 FROM log_deletion_fences WHERE organization_id = NEW.organization_id) BEGIN SELECT RAISE(ABORT, 'Organization log storage has been purged'); END;
CREATE TRIGGER "machine_provider_probe_results_organization_purge_update" BEFORE UPDATE ON "machine_provider_probe_results" WHEN EXISTS (SELECT 1 FROM log_deletion_fences WHERE organization_id = NEW.organization_id) BEGIN SELECT RAISE(ABORT, 'Organization log storage has been purged'); END;
CREATE TRIGGER "provider_probe_receipts_organization_purge_insert" BEFORE INSERT ON "provider_probe_receipts" WHEN EXISTS (SELECT 1 FROM log_deletion_fences WHERE organization_id = NEW.organization_id) BEGIN SELECT RAISE(ABORT, 'Organization log storage has been purged'); END;
CREATE TRIGGER "provider_probe_receipts_organization_purge_update" BEFORE UPDATE ON "provider_probe_receipts" WHEN EXISTS (SELECT 1 FROM log_deletion_fences WHERE organization_id = NEW.organization_id) BEGIN SELECT RAISE(ABORT, 'Organization log storage has been purged'); END;
CREATE TRIGGER "provider_probe_results_organization_purge_insert" BEFORE INSERT ON "provider_probe_results" WHEN EXISTS (SELECT 1 FROM log_deletion_fences WHERE organization_id = NEW.organization_id) BEGIN SELECT RAISE(ABORT, 'Organization log storage has been purged'); END;
CREATE TRIGGER "provider_probe_results_organization_purge_update" BEFORE UPDATE ON "provider_probe_results" WHEN EXISTS (SELECT 1 FROM log_deletion_fences WHERE organization_id = NEW.organization_id) BEGIN SELECT RAISE(ABORT, 'Organization log storage has been purged'); END;
CREATE TRIGGER "provider_event_deliveries_organization_purge_insert" BEFORE INSERT ON "provider_event_deliveries" WHEN EXISTS (SELECT 1 FROM log_deletion_fences WHERE organization_id = NEW.organization_id) BEGIN SELECT RAISE(ABORT, 'Organization log storage has been purged'); END;
CREATE TRIGGER "provider_event_deliveries_organization_purge_update" BEFORE UPDATE ON "provider_event_deliveries" WHEN EXISTS (SELECT 1 FROM log_deletion_fences WHERE organization_id = NEW.organization_id) BEGIN SELECT RAISE(ABORT, 'Organization log storage has been purged'); END;
CREATE TRIGGER "skill_usage_events_organization_purge_insert" BEFORE INSERT ON "skill_usage_events" WHEN EXISTS (SELECT 1 FROM log_deletion_fences WHERE organization_id = NEW.organization_id) BEGIN SELECT RAISE(ABORT, 'Organization log storage has been purged'); END;
CREATE TRIGGER "skill_usage_events_organization_purge_update" BEFORE UPDATE ON "skill_usage_events" WHEN EXISTS (SELECT 1 FROM log_deletion_fences WHERE organization_id = NEW.organization_id) BEGIN SELECT RAISE(ABORT, 'Organization log storage has been purged'); END;
CREATE TRIGGER "tedi_artifact_contribution_receipts_organization_purge_insert" BEFORE INSERT ON "tedi_artifact_contribution_receipts" WHEN EXISTS (SELECT 1 FROM log_deletion_fences WHERE organization_id = NEW.organization_id) BEGIN SELECT RAISE(ABORT, 'Organization log storage has been purged'); END;
CREATE TRIGGER "tedi_artifact_contribution_receipts_organization_purge_update" BEFORE UPDATE ON "tedi_artifact_contribution_receipts" WHEN EXISTS (SELECT 1 FROM log_deletion_fences WHERE organization_id = NEW.organization_id) BEGIN SELECT RAISE(ABORT, 'Organization log storage has been purged'); END;
CREATE TRIGGER "tedi_cron_executions_organization_purge_insert" BEFORE INSERT ON "tedi_cron_executions" WHEN EXISTS (SELECT 1 FROM log_deletion_fences WHERE organization_id = NEW.org_id) BEGIN SELECT RAISE(ABORT, 'Organization log storage has been purged'); END;
CREATE TRIGGER "tedi_cron_executions_organization_purge_update" BEFORE UPDATE ON "tedi_cron_executions" WHEN EXISTS (SELECT 1 FROM log_deletion_fences WHERE organization_id = NEW.org_id) BEGIN SELECT RAISE(ABORT, 'Organization log storage has been purged'); END;
CREATE TRIGGER "tedi_email_events_organization_purge_insert" BEFORE INSERT ON "tedi_email_events" WHEN EXISTS (SELECT 1 FROM log_deletion_fences WHERE organization_id = NEW.organization_id) BEGIN SELECT RAISE(ABORT, 'Organization log storage has been purged'); END;
CREATE TRIGGER "tedi_email_events_organization_purge_update" BEFORE UPDATE ON "tedi_email_events" WHEN EXISTS (SELECT 1 FROM log_deletion_fences WHERE organization_id = NEW.organization_id) BEGIN SELECT RAISE(ABORT, 'Organization log storage has been purged'); END;
