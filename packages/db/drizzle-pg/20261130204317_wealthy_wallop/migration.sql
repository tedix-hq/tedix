CREATE TABLE "workspace_deletion_receipts" (
	"organization_id" text,
	"workspace_id" text,
	"operation_id" text NOT NULL,
	"completed_at" text NOT NULL,
	CONSTRAINT "workspace_deletion_receipts_pkey" PRIMARY KEY("organization_id","workspace_id")
);
--> statement-breakpoint
ALTER TABLE "routing_mode_settings" DROP CONSTRAINT "routing_mode_settings_pkey";--> statement-breakpoint
ALTER TABLE "routing_decisions" RENAME CONSTRAINT "fk_routing_decisions_organization_id_organizations_id_fk" TO "routing_decisions_organization_id_organizations_id_fk";--> statement-breakpoint
ALTER TABLE "routing_mode_settings" RENAME CONSTRAINT "fk_routing_mode_settings_organization_id_organizations_id_fk" TO "routing_mode_settings_organization_id_organizations_id_fk";--> statement-breakpoint
ALTER TABLE "work_items" ADD COLUMN "landed_at" text;--> statement-breakpoint
CREATE UNIQUE INDEX "routing_mode_settings_scope_unique" ON "routing_mode_settings" ("organization_id","scope","scope_id");