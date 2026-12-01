CREATE TABLE `learning_interaction_org_summaries` (
	`organization_id` text PRIMARY KEY,
	`event_count` integer NOT NULL,
	`quality_count` integer NOT NULL,
	`governance_count` integer NOT NULL,
	`lifecycle_count` integer NOT NULL,
	`personal_count` integer NOT NULL,
	CONSTRAINT `fk_learning_interaction_org_summaries_organization_id_organizations_id_fk` FOREIGN KEY (`organization_id`) REFERENCES `organizations`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TRIGGER learning_interaction_org_summary_insert
AFTER INSERT ON learning_interaction_events
BEGIN
	UPDATE learning_interaction_org_summaries SET
		event_count = event_count + 1,
		quality_count = quality_count + (NEW.signal_class = 'quality'),
		governance_count = governance_count + (NEW.signal_class = 'governance'),
		lifecycle_count = lifecycle_count + (NEW.signal_class = 'lifecycle'),
		personal_count = personal_count + (NEW.scope_kind = 'personal')
	WHERE organization_id = NEW.organization_id;
END;
--> statement-breakpoint
CREATE TRIGGER learning_interaction_org_summary_delete
AFTER DELETE ON learning_interaction_events
BEGIN
	UPDATE learning_interaction_org_summaries SET
		event_count = event_count - 1,
		quality_count = quality_count - (OLD.signal_class = 'quality'),
		governance_count = governance_count - (OLD.signal_class = 'governance'),
		lifecycle_count = lifecycle_count - (OLD.signal_class = 'lifecycle'),
		personal_count = personal_count - (OLD.scope_kind = 'personal')
	WHERE organization_id = OLD.organization_id;
END;
--> statement-breakpoint
CREATE TRIGGER learning_interaction_org_summary_update
AFTER UPDATE OF organization_id, signal_class, scope_kind ON learning_interaction_events
WHEN OLD.organization_id <> NEW.organization_id
	OR OLD.signal_class <> NEW.signal_class
	OR OLD.scope_kind <> NEW.scope_kind
BEGIN
	UPDATE learning_interaction_org_summaries SET
		event_count = event_count - 1,
		quality_count = quality_count - (OLD.signal_class = 'quality'),
		governance_count = governance_count - (OLD.signal_class = 'governance'),
		lifecycle_count = lifecycle_count - (OLD.signal_class = 'lifecycle'),
		personal_count = personal_count - (OLD.scope_kind = 'personal')
	WHERE organization_id = OLD.organization_id;
	UPDATE learning_interaction_org_summaries SET
		event_count = event_count + 1,
		quality_count = quality_count + (NEW.signal_class = 'quality'),
		governance_count = governance_count + (NEW.signal_class = 'governance'),
		lifecycle_count = lifecycle_count + (NEW.signal_class = 'lifecycle'),
		personal_count = personal_count + (NEW.scope_kind = 'personal')
	WHERE organization_id = NEW.organization_id;
END;
