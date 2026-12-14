-- No routing code reads explorationShare or clefMinConfidence, and the strict
-- policy schema no longer accepts them, so remove them from every revision.
-- Revision numbers stay, so editors holding the current revision can save.
UPDATE runner_policy_revisions
SET policy = jsonb_set(policy, '{routing}',
      (policy->'routing') - 'explorationShare' - 'clefMinConfidence')
WHERE policy->'routing' ?| ARRAY['explorationShare', 'clefMinConfidence'];
