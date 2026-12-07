CREATE TABLE "personal_agent_device_grants" (
	"organization_id" text,
	"device_digest" text,
	"user_digest" text NOT NULL,
	"client_id" text NOT NULL,
	"consent" text NOT NULL,
	"expires_at" bigint NOT NULL,
	"next_poll_at" bigint NOT NULL,
	"poll_interval" bigint NOT NULL,
	"decided_at" bigint,
	"subject" text,
	CONSTRAINT "personal_agent_device_grants_pkey" PRIMARY KEY("organization_id","device_digest")
);
--> statement-breakpoint
CREATE UNIQUE INDEX "personal_agent_device_grants_user" ON "personal_agent_device_grants" ("organization_id","user_digest");--> statement-breakpoint
CREATE INDEX "personal_agent_device_grants_expiry" ON "personal_agent_device_grants" ("organization_id","expires_at");--> statement-breakpoint
ALTER TABLE "personal_agent_device_grants" ADD CONSTRAINT "personal_agent_device_grants_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE;