CREATE TABLE "log_core_mcp_attribution_keys" (
	"organization_id" text NOT NULL,
	"principal_id" text NOT NULL,
	"target_id" text NOT NULL,
	PRIMARY KEY ("organization_id", "principal_id", "target_id")
);
CREATE INDEX "idx_external_agent_attribution_org_occurred" ON "external_agent_attributions" ("organization_id", "occurred_at", "principal_id");
CREATE TRIGGER "log_core_mcp_attribution_keys_organization_purge_insert" BEFORE INSERT ON "log_core_mcp_attribution_keys" WHEN EXISTS (SELECT 1 FROM log_deletion_fences WHERE organization_id = NEW.organization_id) BEGIN SELECT RAISE(ABORT, 'Organization log storage has been purged'); END;
CREATE TRIGGER "log_core_mcp_attribution_keys_organization_purge_update" BEFORE UPDATE ON "log_core_mcp_attribution_keys" WHEN EXISTS (SELECT 1 FROM log_deletion_fences WHERE organization_id = NEW.organization_id) BEGIN SELECT RAISE(ABORT, 'Organization log storage has been purged'); END;
