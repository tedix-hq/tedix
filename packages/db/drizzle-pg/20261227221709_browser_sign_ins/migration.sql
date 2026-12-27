CREATE TABLE "browser_sign_in_tedis" (
	"sign_in_id" text,
	"tedi_id" text,
	"created_at" text NOT NULL,
	CONSTRAINT "browser_sign_in_tedis_pkey" PRIMARY KEY("sign_in_id","tedi_id")
);
--> statement-breakpoint
CREATE TABLE "browser_sign_ins" (
	"id" text PRIMARY KEY,
	"organization_id" text NOT NULL,
	"user_id" text NOT NULL,
	"site" text NOT NULL,
	"encrypted_state" text NOT NULL,
	"created_at" text NOT NULL,
	"kept_at" text NOT NULL,
	"expires_at" text NOT NULL,
	"last_used_at" text,
	"last_used_tedi_id" text
);
--> statement-breakpoint
CREATE INDEX "idx_browser_sign_in_tedis_tedi" ON "browser_sign_in_tedis" ("tedi_id");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_browser_sign_ins_person_site" ON "browser_sign_ins" ("organization_id","user_id","site");--> statement-breakpoint
ALTER TABLE "browser_sign_in_tedis" ADD CONSTRAINT "browser_sign_in_tedis_sign_in_id_browser_sign_ins_id_fk" FOREIGN KEY ("sign_in_id") REFERENCES "browser_sign_ins"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "browser_sign_in_tedis" ADD CONSTRAINT "browser_sign_in_tedis_tedi_id_tedis_id_fk" FOREIGN KEY ("tedi_id") REFERENCES "tedis"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "browser_sign_ins" ADD CONSTRAINT "browser_sign_ins_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE;