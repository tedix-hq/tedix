CREATE TABLE "routing_decisions" (
	"id" text PRIMARY KEY,
	"organization_id" text NOT NULL,
	"work_item_id" text,
	"work_title" text,
	"mode" text NOT NULL,
	"mode_source" text NOT NULL,
	"status" text NOT NULL,
	"executor" text,
	"likelihood" double precision,
	"offered" jsonb NOT NULL,
	"model" text NOT NULL,
	"latency_ms" bigint NOT NULL,
	"reason" text,
	"created_at" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "routing_mode_settings" (
	"organization_id" text,
	"scope" text,
	"scope_id" text,
	"mode" text NOT NULL,
	"economy_success_floor" double precision,
	"label" text,
	"updated_by" text,
	"updated_at" text DEFAULT to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS') NOT NULL,
	CONSTRAINT "routing_mode_settings_pkey" PRIMARY KEY("organization_id","scope","scope_id")
);
--> statement-breakpoint
CREATE INDEX "routing_decisions_org_created_idx" ON "routing_decisions" ("organization_id","created_at");--> statement-breakpoint
ALTER TABLE "routing_decisions" ADD CONSTRAINT "fk_routing_decisions_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "routing_mode_settings" ADD CONSTRAINT "fk_routing_mode_settings_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE;