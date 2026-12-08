CREATE TABLE `routing_profile_feedback` (
	`id` text PRIMARY KEY,
	`organization_id` text NOT NULL,
	`scope` text NOT NULL,
	`scope_id` text NOT NULL,
	`work_item_id` text NOT NULL,
	`reason` text NOT NULL,
	`bar_points` integer NOT NULL,
	`success_value_percent` integer NOT NULL,
	`created_at` text NOT NULL,
	CONSTRAINT `fk_routing_profile_feedback_organization_id_organizations_id_fk` FOREIGN KEY (`organization_id`) REFERENCES `organizations`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE `routing_profiles` (
	`organization_id` text NOT NULL,
	`scope` text NOT NULL,
	`scope_id` text NOT NULL,
	`patch` text,
	`updated_at` text NOT NULL,
	CONSTRAINT `routing_profiles_pk` PRIMARY KEY(`organization_id`, `scope`, `scope_id`),
	CONSTRAINT `fk_routing_profiles_organization_id_organizations_id_fk` FOREIGN KEY (`organization_id`) REFERENCES `organizations`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE INDEX `routing_profile_feedback_scope_idx` ON `routing_profile_feedback` (`organization_id`,`scope`,`scope_id`,`created_at`);
--> statement-breakpoint
CREATE TRIGGER routing_profile_learn_after_work_event
AFTER INSERT ON work_events
WHEN NEW.actor_type = 'user' AND NEW.event_type IN ('work.assigned', 'attempt.settled', 'work.review_failed', 'work.review_queued')
BEGIN
	INSERT INTO routing_profile_feedback (
		id, organization_id, scope, scope_id, work_item_id, reason, bar_points, success_value_percent, created_at
	)
	SELECT NEW.id, NEW.org_id,
		iif(w.accountable_owner_type = 'user' AND w.accountable_owner_id IS NOT NULL, 'owner',
			iif(w.project_id IS NOT NULL, 'project', 'organization')),
		coalesce(iif(w.accountable_owner_type = 'user', w.accountable_owner_id, NULL), w.project_id, NEW.org_id),
		NEW.work_item_id,
		iif(NEW.event_type = 'work.assigned',
			'Owner changed the assigned executor from ' || json_extract(NEW.payload, '$.previousExecutor.id')
				|| ' to ' || json_extract(NEW.payload, '$.executor.id'),
			iif(NEW.event_type = 'work.review_queued',
				'Owner requested another review: ' || substr(coalesce(json_extract(NEW.payload, '$.reason'), ''), 1, 400),
				iif(NEW.event_type = 'attempt.settled',
					'Owner rejected the result: ' || substr(coalesce(json_extract(NEW.payload, '$.summary'), ''), 1, 400),
					'Owner failed the independent review'))),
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
			(NEW.event_type = 'work.assigned' AND json_extract(NEW.payload, '$.previousExecutor.id') IS NOT NULL
				AND json_extract(NEW.payload, '$.executor.id') IS NOT NULL)
			OR (NEW.event_type = 'attempt.settled' AND json_extract(NEW.payload, '$.outcome') = 'rejected')
			OR NEW.event_type = 'work.review_failed'
			OR (NEW.event_type = 'work.review_queued' AND json_extract(NEW.payload, '$.ownerDecision') = 'recheck')
		);
END;
