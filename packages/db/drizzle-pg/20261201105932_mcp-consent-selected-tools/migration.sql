ALTER TABLE "mcp_consent_grants" ADD COLUMN "selected_tools" jsonb;--> statement-breakpoint
ALTER TABLE "mcp_consent_pending" ADD COLUMN "selected_tools" jsonb;--> statement-breakpoint
ALTER TABLE "mcp_consent_selections" ADD COLUMN "selected_tools" jsonb;