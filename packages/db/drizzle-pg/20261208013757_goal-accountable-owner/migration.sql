ALTER TABLE "tedi_objectives" ADD COLUMN "accountable_owner_type" text;--> statement-breakpoint
ALTER TABLE "tedi_objectives" ADD COLUMN "accountable_owner_id" text;--> statement-breakpoint
UPDATE "tedi_objectives" SET "accountable_owner_type" = 'tedi', "accountable_owner_id" = "tedi_id";--> statement-breakpoint
ALTER TABLE "tedi_objectives" ALTER COLUMN "accountable_owner_type" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "tedi_objectives" ALTER COLUMN "accountable_owner_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "tedi_objectives" ALTER COLUMN "tedi_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "tedi_objectives" DROP CONSTRAINT "tedi_objectives_tedi_id_tedis_id_fk", ADD CONSTRAINT "tedi_objectives_tedi_id_tedis_id_fk" FOREIGN KEY ("tedi_id") REFERENCES "tedis"("id") ON DELETE SET NULL;
