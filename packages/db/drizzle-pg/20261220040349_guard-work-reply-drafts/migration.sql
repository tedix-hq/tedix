-- Enforce the D1 write constraints on Postgres without rewriting old drafts.
ALTER TABLE "work_interaction_reply_drafts" ADD CONSTRAINT "chk_work_interaction_reply_draft_body" CHECK (length("body") BETWEEN 1 AND 6000) NOT VALID;
--> statement-breakpoint
ALTER TABLE "work_interaction_reply_drafts" ADD CONSTRAINT "chk_work_interaction_reply_draft_rationale" CHECK (length("rationale") BETWEEN 1 AND 2000) NOT VALID;
--> statement-breakpoint
ALTER TABLE "work_interaction_reply_drafts" ADD CONSTRAINT "chk_work_interaction_reply_draft_turn_type" CHECK ("turn_type" IS NULL OR length("turn_type") BETWEEN 1 AND 64) NOT VALID;
--> statement-breakpoint
ALTER TABLE "work_interaction_reply_drafts" ADD CONSTRAINT "chk_work_interaction_reply_draft_delivery" CHECK ("delivery" IN ('review','auto')) NOT VALID;
