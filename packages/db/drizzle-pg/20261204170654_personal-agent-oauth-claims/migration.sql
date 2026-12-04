CREATE TABLE "personal_agent_oauth_claims" (
	"organization_id" text,
	"digest" text,
	"expires_at" bigint NOT NULL,
	CONSTRAINT "personal_agent_oauth_claims_pkey" PRIMARY KEY("organization_id","digest")
);
--> statement-breakpoint
CREATE INDEX "personal_agent_oauth_claims_expiry" ON "personal_agent_oauth_claims" ("organization_id","expires_at");--> statement-breakpoint
ALTER TABLE "personal_agent_oauth_claims" ADD CONSTRAINT "personal_agent_oauth_claims_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE;