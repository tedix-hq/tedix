ALTER TABLE "routing_decisions" ADD COLUMN "decider" text;--> statement-breakpoint
ALTER TABLE "routing_decisions" ADD COLUMN "work_version" bigint;--> statement-breakpoint
ALTER TABLE "routing_decisions" ADD COLUMN "detail" jsonb;--> statement-breakpoint
ALTER TABLE "routing_decisions" ADD COLUMN "fingerprint" text;--> statement-breakpoint
CREATE INDEX "routing_decisions_item_created_idx" ON "routing_decisions" ("organization_id","work_item_id","created_at","id");