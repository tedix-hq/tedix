-- Persist the default already used by acceptance and lane discovery.
-- Leave holds, dependency relations, and admission revisions intact.
UPDATE work_items
SET executor_type = 'external_agent',
    executor_id = 'any-local',
    dispatch_state = COALESCE(dispatch_state, 'ready')
WHERE disposition = 'accepted'
  AND executor_type IS NULL
  AND executor_id IS NULL;
