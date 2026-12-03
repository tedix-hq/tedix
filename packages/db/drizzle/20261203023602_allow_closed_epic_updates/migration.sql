DROP TRIGGER `work_case_owner_update_guard`;--> statement-breakpoint
CREATE TRIGGER `work_case_owner_update_guard` BEFORE UPDATE ON `work_cases`
BEGIN
	SELECT RAISE(ABORT,'invalid case transition') WHERE NEW.`stage` NOT IN ('investigating','planning','executing','monitoring','closed') OR NEW.`version`<>OLD.`version`+1 OR NEW.`id`<>OLD.`id` OR NEW.`org_id`<>OLD.`org_id` OR (NEW.`stage`='closed')<>(NEW.`closed_at` IS NOT NULL);
	SELECT RAISE(ABORT,'invalid case owner') WHERE NOT (
		(NEW.`accountable_owner_type`='user' AND EXISTS(SELECT 1 FROM `organization_members` m WHERE m.`organization_id`=NEW.`org_id` AND m.`user_id`=NEW.`accountable_owner_id` AND m.`status`='active')) OR
		(NEW.`accountable_owner_type`='tedi' AND EXISTS(SELECT 1 FROM `tedis` t WHERE t.`organization_id`=NEW.`org_id` AND t.`id`=NEW.`accountable_owner_id` AND t.`retired_at` IS NULL)) OR
		(NEW.`accountable_owner_type`='system' AND NEW.`accountable_owner_id`='tedix')
	);
	SELECT RAISE(ABORT,'cross-org case objective') WHERE NEW.`objective_id` IS NOT NULL AND NOT EXISTS(SELECT 1 FROM `tedi_objectives` o WHERE o.`org_id`=NEW.`org_id` AND o.`id`=NEW.`objective_id`);
	SELECT RAISE(ABORT,'case has non-terminal work') WHERE NEW.`stage`='closed' AND EXISTS(
		SELECT 1 FROM `work_case_items` ci JOIN `work_items` wi ON wi.`org_id`=ci.`org_id` AND wi.`id`=ci.`work_item_id`
		WHERE ci.`org_id`=NEW.`org_id` AND ci.`case_id`=NEW.`id` AND wi.`disposition` NOT IN ('completed','cancelled')
	);
END;
