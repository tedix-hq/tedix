-- Medium-risk Work no longer gets a separate check by default (high and critical keep a person's approval).
-- Work not yet handed in adopts the new default.
UPDATE work_items
SET review_policy = 'none', version = version + 1
WHERE risk_level = 'medium' AND review_policy = 'check' AND handed_in_at IS NULL
    AND review_of_work_item_id IS NULL AND COALESCE(metadata->>'destructive', 'false') <> 'true';
--> statement-breakpoint
-- Release the 30 Nov backlog: handed-in medium-risk Work whose check has not produced a verdict
-- and is not running completes under the new policy; its unused check is cancelled.
WITH released AS (
    UPDATE work_items w
    SET review_policy = 'none', disposition = 'completed', completed_at = w.handed_in_at,
        review_due_at = NULL, version = w.version + 1,
        metadata = w.metadata || jsonb_build_object('reviewReleasedBy', 'default-policy-none')
    WHERE w.risk_level = 'medium' AND w.review_policy = 'check' AND w.disposition = 'accepted'
        AND w.handed_in_at IS NOT NULL AND w.review_work_item_id IS NOT NULL
        AND w.review_of_work_item_id IS NULL AND COALESCE(w.metadata->>'destructive', 'false') <> 'true'
        AND EXISTS (SELECT 1 FROM work_items c WHERE c.org_id = w.org_id AND c.id = w.review_work_item_id AND c.disposition = 'accepted')
        AND NOT EXISTS (
            SELECT 1 FROM work_attempts ca
            WHERE ca.org_id = w.org_id AND ca.work_item_id = w.review_work_item_id
                AND ca.runtime_state IN ('queued', 'running', 'waiting', 'retrying')
        )
    RETURNING w.org_id, w.review_work_item_id
)
UPDATE work_items c
SET disposition = 'cancelled', dispatch_state = 'held', version = c.version + 1,
    metadata = c.metadata || jsonb_build_object('reviewReleased', true)
FROM released r
WHERE c.org_id = r.org_id AND c.id = r.review_work_item_id;
