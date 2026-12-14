-- Move stored organization settings off their old shapes so the read paths
-- that translated them can go (Work 5f4c9376).
-- 1. Owned channel: give slug-only publishers the id of the active tedi that
--    holds the slug, as reads did, then drop the slug everywhere. A slug with
--    no active tedi resolved to no publisher and still does.
UPDATE organizations
SET metadata = json_set(metadata, '$.ownedChannel.publisherTediId', (
  SELECT tedis.id FROM tedis
  WHERE tedis.organization_id = organizations.id
    AND tedis.slug = trim(json_extract(organizations.metadata, '$.ownedChannel.publisherTediSlug'))
    AND tedis.status = 'active'
  LIMIT 1))
WHERE CASE WHEN json_valid(metadata) THEN
    json_type(metadata, '$.ownedChannel.publisherTediSlug') = 'text'
    AND (json_type(metadata, '$.ownedChannel.publisherTediId') IS NOT 'text'
      OR trim(json_extract(metadata, '$.ownedChannel.publisherTediId')) = '')
  ELSE 0 END
  AND EXISTS (
    SELECT 1 FROM tedis
    WHERE tedis.organization_id = organizations.id
      AND tedis.slug = trim(json_extract(organizations.metadata, '$.ownedChannel.publisherTediSlug'))
      AND tedis.status = 'active');
--> statement-breakpoint
UPDATE organizations
SET metadata = json_remove(metadata, '$.ownedChannel.publisherTediSlug')
WHERE CASE WHEN json_valid(metadata) THEN
    json_type(metadata, '$.ownedChannel.publisherTediSlug') IS NOT NULL
  ELSE 0 END;
--> statement-breakpoint
-- 2. Jev: minConfidence under contextRanking and skillRanking was never a
--    threshold; the strict settings schema now rejects it, which would turn
--    Jev off for the organization, so remove it.
UPDATE organizations
SET metadata = json_remove(metadata,
  '$.jev.purposes.contextRanking.minConfidence',
  '$.jev.purposes.skillRanking.minConfidence')
WHERE CASE WHEN json_valid(metadata) THEN
    json_type(metadata, '$.jev.purposes.contextRanking.minConfidence') IS NOT NULL
    OR json_type(metadata, '$.jev.purposes.skillRanking.minConfidence') IS NOT NULL
  ELSE 0 END;
