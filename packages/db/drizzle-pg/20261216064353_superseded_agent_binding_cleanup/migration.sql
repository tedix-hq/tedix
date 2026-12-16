CREATE TABLE "external_agent_binding_cleanup" (
	"client_record_id" text PRIMARY KEY,
	"organization_id" text NOT NULL,
	"principal_id" text NOT NULL,
	"mcp_server_id" text NOT NULL,
	"queued_at" text NOT NULL,
	"attempted_at" text,
	"cleaned_at" text
);
--> statement-breakpoint
CREATE INDEX "idx_external_agent_binding_cleanup_pending" ON "external_agent_binding_cleanup" ("cleaned_at");--> statement-breakpoint
CREATE INDEX "idx_external_agent_binding_cleanup_principal" ON "external_agent_binding_cleanup" ("organization_id","principal_id");--> statement-breakpoint
ALTER TABLE "external_agent_binding_cleanup" ADD CONSTRAINT "fk_external_agent_binding_cleanup_principal_org" FOREIGN KEY ("organization_id","principal_id") REFERENCES "external_agent_principals"("organization_id","id") ON DELETE CASCADE;