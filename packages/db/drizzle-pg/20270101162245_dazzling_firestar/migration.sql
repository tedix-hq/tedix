CREATE TABLE "os_customer_matches" (
	"organization_id" text,
	"workspace_id" text,
	"customer_key" text,
	"record_kind" text,
	"record_id" text,
	"decision" text NOT NULL,
	"decided_by_kind" text NOT NULL,
	"decided_by_id" text NOT NULL,
	"decided_at" text NOT NULL,
	CONSTRAINT "os_customer_matches_pkey" PRIMARY KEY("organization_id","workspace_id","customer_key","record_kind","record_id")
);
--> statement-breakpoint
ALTER TABLE "os_customer_matches" ADD CONSTRAINT "os_customer_matches_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "os_customer_matches" ADD CONSTRAINT "os_customer_matches_workspace_id_os_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "os_workspaces"("id") ON DELETE CASCADE;