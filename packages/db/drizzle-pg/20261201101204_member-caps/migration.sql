CREATE TABLE "billing_member_credit_notices" (
	"organization_id" text,
	"period_start" text,
	"user_id" text,
	"threshold" bigint,
	"reached_at" text NOT NULL,
	"deliveries_planned_at" text,
	CONSTRAINT "billing_member_credit_notices_pkey" PRIMARY KEY("organization_id","period_start","user_id","threshold")
);
--> statement-breakpoint
CREATE TABLE "billing_member_credit_top_ups" (
	"id" text PRIMARY KEY,
	"organization_id" text NOT NULL,
	"period_start" text NOT NULL,
	"user_id" text NOT NULL,
	"credits" bigint NOT NULL,
	"granted_by" text NOT NULL,
	"reason" text,
	"idempotency_key" text NOT NULL,
	"created_at" text DEFAULT to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS') NOT NULL
);
--> statement-breakpoint
ALTER TABLE "billing_accounts" ADD COLUMN "default_member_cap_credits" bigint;--> statement-breakpoint
ALTER TABLE "billing_credit_notice_deliveries" ADD COLUMN "subject_key" text DEFAULT '' NOT NULL;--> statement-breakpoint
DROP INDEX "uniq_billing_credit_notice_delivery";--> statement-breakpoint
CREATE UNIQUE INDEX "uniq_billing_credit_notice_delivery" ON "billing_credit_notice_deliveries" ("organization_id","period_start","threshold","subject_key","channel","recipient_user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "uniq_billing_member_credit_top_up_idempotency" ON "billing_member_credit_top_ups" ("idempotency_key");--> statement-breakpoint
CREATE INDEX "idx_billing_member_credit_top_up_member" ON "billing_member_credit_top_ups" ("organization_id","period_start","user_id");--> statement-breakpoint
ALTER TABLE "billing_member_credit_notices" ADD CONSTRAINT "billing_member_credit_notices_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "billing_member_credit_top_ups" ADD CONSTRAINT "billing_member_credit_top_ups_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE;