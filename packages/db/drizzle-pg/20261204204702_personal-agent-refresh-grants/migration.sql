CREATE TABLE "personal_agent_refresh_grants" (
	"organization_id" text,
	"id" text,
	"generation" bigint DEFAULT 0 NOT NULL,
	"expires_at" bigint NOT NULL,
	"revoked_at" bigint,
	CONSTRAINT "personal_agent_refresh_grants_pkey" PRIMARY KEY("organization_id","id")
);
--> statement-breakpoint
CREATE INDEX "personal_agent_refresh_grants_expiry" ON "personal_agent_refresh_grants" ("organization_id","expires_at");--> statement-breakpoint
ALTER TABLE "personal_agent_refresh_grants" ADD CONSTRAINT "personal_agent_refresh_grants_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE;