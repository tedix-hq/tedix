-- Approval history retains the original events. Keep reflected receipts
-- recoverable while excluding them from every active memory read.
UPDATE public.memory_facts
SET archived_at = to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
WHERE archived_at IS NULL
  AND source LIKE 'home:reflection:%'
  AND metadata ->> 'homeProducer' = 'home-reflection'
  AND metadata ->> 'decisionAction' IN (
    'approval.approved', 'approval.rejected', 'home.plan.approved', 'home.plan.rejected'
  );
