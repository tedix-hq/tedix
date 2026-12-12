CREATE TABLE "tedi_memory_store_routes" (
	"organization_id" text PRIMARY KEY,
	"plane" text NOT NULL,
	"parity_digest" text,
	"updated_by" text NOT NULL,
	"updated_at" text NOT NULL
);
--> statement-breakpoint
ALTER TABLE "tedi_memory_store_routes" ADD CONSTRAINT "tedi_memory_store_routes_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE;