-- Move stored settings off their old shapes so the read paths that
-- translated them can go (Work 5f4c9376). Mirrors the D1 migration
-- 20261214231408 and also strips runner routing keys nothing reads.
-- 1. Owned channel: give slug-only publishers the id of the active tedi that
--    holds the slug, as reads did, then drop the slug everywhere.
UPDATE organizations AS o
SET metadata = jsonb_set(o.metadata, '{ownedChannel,publisherTediId}', to_jsonb(t.id))
FROM tedis AS t
WHERE jsonb_typeof(o.metadata #> '{ownedChannel,publisherTediSlug}') = 'string'
  AND COALESCE(btrim(CASE
      WHEN jsonb_typeof(o.metadata #> '{ownedChannel,publisherTediId}') = 'string'
      THEN o.metadata #>> '{ownedChannel,publisherTediId}' END), '') = ''
  AND t.organization_id = o.id
  AND t.status = 'active'
  AND t.slug = btrim(o.metadata #>> '{ownedChannel,publisherTediSlug}');
--> statement-breakpoint
UPDATE organizations
SET metadata = metadata #- '{ownedChannel,publisherTediSlug}'
WHERE metadata #> '{ownedChannel,publisherTediSlug}' IS NOT NULL;
--> statement-breakpoint
-- 2. Jev: drop the v1 minConfidence the strict settings schema now rejects.
UPDATE organizations
SET metadata = metadata
  #- '{jev,purposes,contextRanking,minConfidence}'
  #- '{jev,purposes,skillRanking,minConfidence}'
WHERE metadata #> '{jev,purposes,contextRanking,minConfidence}' IS NOT NULL
   OR metadata #> '{jev,purposes,skillRanking,minConfidence}' IS NOT NULL;
--> statement-breakpoint
-- 3. Runner routing: decide and decideModel are no longer read or accepted.
--    Revision numbers stay, so editors holding the current revision can save.
UPDATE runner_policy_revisions
SET policy = jsonb_set(policy, '{routing}',
      (policy->'routing') - 'decide' - 'decideModel')
WHERE policy->'routing' ?| ARRAY['decide', 'decideModel'];
