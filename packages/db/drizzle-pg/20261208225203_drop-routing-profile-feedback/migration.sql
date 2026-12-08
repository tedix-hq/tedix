-- tedix: destructive-reviewed Work-Item: 17e91c6a-7d71-4cd3-a5aa-1eb160fc8dfb
-- Drops unused derived feedback. See the Work Item for the recovery plan.
DROP TRIGGER IF EXISTS "routing_profile_learn_after_work_event" ON "work_events";
--> statement-breakpoint
DROP FUNCTION IF EXISTS "routing_profile_learn_after_work_event"();
--> statement-breakpoint
DROP TABLE "routing_profile_feedback";
