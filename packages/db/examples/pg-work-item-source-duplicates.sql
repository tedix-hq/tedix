-- Read-only preflight for the Work source owner uniqueness upgrade.
-- Run against an authorized copy of the target database. Zero rows means
-- no duplicates at the time of this read. The migration rechecks under lock.
SELECT org_id, provider, external_id, project_id, work_item_id,
       count(*) AS source_count
FROM public.work_item_sources
GROUP BY org_id, provider, external_id, project_id, work_item_id
HAVING count(*) > 1
ORDER BY org_id, provider, external_id, project_id, work_item_id;
