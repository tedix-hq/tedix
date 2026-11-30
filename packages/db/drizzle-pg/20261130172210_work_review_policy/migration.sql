ALTER TABLE "work_items" ADD COLUMN "review_policy" text DEFAULT 'check' NOT NULL;--> statement-breakpoint
ALTER TABLE "work_items" ADD COLUMN "handed_in_at" text;--> statement-breakpoint
ALTER TABLE "work_items" ADD COLUMN "handed_in_attempt_id" text;--> statement-breakpoint
ALTER TABLE "work_items" ADD COLUMN "review_due_at" text;--> statement-breakpoint
ALTER TABLE "work_items" ADD COLUMN "review_work_item_id" text;--> statement-breakpoint
ALTER TABLE "work_items" ADD COLUMN "review_of_work_item_id" text;--> statement-breakpoint
ALTER TABLE "work_items" ADD COLUMN "review_round" bigint DEFAULT 0 NOT NULL;
