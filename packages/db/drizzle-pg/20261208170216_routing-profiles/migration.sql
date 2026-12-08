CREATE TABLE "routing_profile_feedback" (
	"id" text PRIMARY KEY,
	"organization_id" text NOT NULL,
	"scope" text NOT NULL,
	"scope_id" text NOT NULL,
	"work_item_id" text NOT NULL,
	"reason" text NOT NULL,
	"bar_points" bigint NOT NULL,
	"success_value_percent" bigint NOT NULL,
	"created_at" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "routing_profiles" (
	"organization_id" text,
	"scope" text,
	"scope_id" text,
	"patch" jsonb,
	"updated_at" text NOT NULL,
	CONSTRAINT "routing_profiles_pkey" PRIMARY KEY("organization_id","scope","scope_id")
);
--> statement-breakpoint
CREATE INDEX "routing_profile_feedback_scope_idx" ON "routing_profile_feedback" ("organization_id","scope","scope_id","created_at");--> statement-breakpoint
ALTER TABLE "routing_profile_feedback" ADD CONSTRAINT "routing_profile_feedback_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "routing_profiles" ADD CONSTRAINT "routing_profiles_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE;
--> statement-breakpoint
CREATE FUNCTION routing_profile_learn_after_work_event() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
	INSERT INTO routing_profile_feedback (
		id, organization_id, scope, scope_id, work_item_id, reason, bar_points, success_value_percent, created_at
	)
	SELECT NEW.id, NEW.org_id,
		CASE WHEN w.accountable_owner_type = 'user' AND w.accountable_owner_id IS NOT NULL THEN 'owner'
			WHEN w.project_id IS NOT NULL THEN 'project' ELSE 'organization' END,
		coalesce(CASE WHEN w.accountable_owner_type = 'user' THEN w.accountable_owner_id END, w.project_id, NEW.org_id),
		NEW.work_item_id,
		CASE WHEN NEW.event_type = 'work.assigned'
			THEN 'Owner changed the assigned executor from ' || (NEW.payload #>> '{previousExecutor,id}')
				|| ' to ' || (NEW.payload #>> '{executor,id}')
			WHEN NEW.event_type = 'work.review_queued'
			THEN 'Owner requested another review: ' || left(coalesce(NEW.payload ->> 'reason', ''), 400)
			WHEN NEW.event_type = 'attempt.settled'
			THEN 'Owner rejected the result: ' || left(coalesce(NEW.payload ->> 'summary', ''), 400)
			ELSE 'Owner failed the independent review' END,
		1, 5, NEW.occurred_at
	FROM work_items w
	WHERE w.id = NEW.work_item_id AND w.org_id = NEW.org_id
		AND ((w.accountable_owner_type = 'user' AND w.accountable_owner_id = NEW.actor_id)
			OR EXISTS (
				SELECT 1 FROM organization_members m
				WHERE m.organization_id = NEW.org_id AND m.user_id = NEW.actor_id
					AND m.status = 'active' AND m.role = 'owner' AND m.kind = 'human'
			))
		AND (
			(NEW.event_type = 'work.assigned' AND NEW.payload #>> '{previousExecutor,id}' IS NOT NULL
				AND NEW.payload #>> '{executor,id}' IS NOT NULL)
			OR (NEW.event_type = 'attempt.settled' AND NEW.payload ->> 'outcome' = 'rejected')
			OR NEW.event_type = 'work.review_failed'
			OR (NEW.event_type = 'work.review_queued' AND NEW.payload ->> 'ownerDecision' = 'recheck')
		);
	RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER routing_profile_learn_after_work_event
AFTER INSERT ON work_events
FOR EACH ROW
WHEN (NEW.actor_type = 'user' AND NEW.event_type IN ('work.assigned', 'attempt.settled', 'work.review_failed', 'work.review_queued'))
EXECUTE FUNCTION routing_profile_learn_after_work_event();
