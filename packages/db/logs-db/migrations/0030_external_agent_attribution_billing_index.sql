CREATE INDEX "idx_external_agent_attribution_org_principal_occurred" ON "external_agent_attributions" ("organization_id", "principal_id", "occurred_at");
