CREATE TABLE "workspace_output_deletions" (
	"organization_id" text,
	"output_id" text,
	CONSTRAINT "workspace_output_deletions_pkey" PRIMARY KEY("organization_id","output_id")
);
--> statement-breakpoint
ALTER TABLE "workspace_output_deletions" ADD CONSTRAINT "workspace_output_deletions_v1etq7Jhx9Lk_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE;