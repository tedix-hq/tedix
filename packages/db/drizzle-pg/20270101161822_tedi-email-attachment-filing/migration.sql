CREATE TABLE "tedi_email_attachment_filings" (
	"attachment_id" text PRIMARY KEY,
	"organization_id" text NOT NULL,
	"tedi_id" text NOT NULL,
	"message_id" text NOT NULL,
	"sender" text NOT NULL,
	"workspace_id" text NOT NULL,
	"folder_path" text,
	"file_name" text NOT NULL,
	"reason" text NOT NULL,
	"output_id" text,
	"corrected" boolean DEFAULT false NOT NULL,
	"filed_by" text,
	"filed_at" text
);
--> statement-breakpoint
CREATE TABLE "tedi_email_auto_filing" (
	"tedi_id" text,
	"sender" text,
	"organization_id" text NOT NULL,
	"enabled_by" text NOT NULL,
	"enabled_at" text NOT NULL,
	CONSTRAINT "tedi_email_auto_filing_pkey" PRIMARY KEY("tedi_id","sender")
);
--> statement-breakpoint
CREATE INDEX "idx_tedi_email_filings_sender" ON "tedi_email_attachment_filings" ("tedi_id","sender","filed_at");--> statement-breakpoint
CREATE INDEX "idx_tedi_email_filings_message" ON "tedi_email_attachment_filings" ("message_id");--> statement-breakpoint
ALTER TABLE "tedi_email_attachment_filings" ADD CONSTRAINT "tedi_email_filings_attachment_id_fk" FOREIGN KEY ("attachment_id") REFERENCES "tedi_email_attachments"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "tedi_email_attachment_filings" ADD CONSTRAINT "tedi_email_filings_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "tedi_email_attachment_filings" ADD CONSTRAINT "tedi_email_filings_tedi_id_fk" FOREIGN KEY ("tedi_id") REFERENCES "tedis"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "tedi_email_auto_filing" ADD CONSTRAINT "tedi_email_auto_filing_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "tedi_email_auto_filing" ADD CONSTRAINT "tedi_email_auto_filing_tedi_id_fk" FOREIGN KEY ("tedi_id") REFERENCES "tedis"("id") ON DELETE CASCADE;