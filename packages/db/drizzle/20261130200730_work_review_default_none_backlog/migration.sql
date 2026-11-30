-- Medium-risk Work no longer gets a separate check by default (high and critical keep a person's approval).
-- Work not yet handed in adopts the new default.
UPDATE work_items
SET review_policy = 'none', version = version + 1
WHERE risk_level = 'medium' AND review_policy = 'check' AND handed_in_at IS NULL
    AND review_of_work_item_id IS NULL AND COALESCE(json_extract(metadata, '$.destructive'), 0) <> 1;
--> statement-breakpoint
-- Release the 30 Nov backlog: handed-in medium-risk Work whose check has not produced a verdict
-- and is not running completes under the new policy; its unused check is cancelled.
UPDATE work_items
SET disposition = 'cancelled', dispatch_state = 'held', version = version + 1,
    metadata = json_set(metadata, '$.reviewReleased', json('true'))
WHERE disposition = 'accepted' AND review_of_work_item_id IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM work_attempts ca WHERE ca.org_id = work_items.org_id AND ca.work_item_id = work_items.id AND ca.runtime_state IN ('queued', 'running', 'waiting', 'retrying'))
    AND EXISTS (
        SELECT 1 FROM work_items w
        WHERE w.org_id = work_items.org_id AND w.review_work_item_id = work_items.id
            AND w.risk_level = 'medium' AND w.review_policy = 'check' AND w.disposition = 'accepted'
            AND w.handed_in_at IS NOT NULL AND w.review_of_work_item_id IS NULL
            AND COALESCE(json_extract(w.metadata, '$.destructive'), 0) <> 1
    );
--> statement-breakpoint
UPDATE work_items
SET review_policy = 'none', disposition = 'completed', completed_at = handed_in_at,
    review_due_at = NULL, version = version + 1,
    metadata = json_set(metadata, '$.reviewReleasedBy', 'default-policy-none')
WHERE risk_level = 'medium' AND review_policy = 'check' AND disposition = 'accepted'
    AND handed_in_at IS NOT NULL AND review_work_item_id IS NOT NULL AND review_of_work_item_id IS NULL
    AND COALESCE(json_extract(metadata, '$.destructive'), 0) <> 1
    AND EXISTS (SELECT 1 FROM work_items c WHERE c.org_id = work_items.org_id AND c.id = work_items.review_work_item_id AND c.disposition = 'cancelled' AND json_extract(c.metadata, '$.reviewReleased') = 1);
