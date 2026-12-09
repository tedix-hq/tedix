-- "native-marketing" is now the only marketing starter, named "marketing".
-- Sites recorded as "marketing" keep that slug; resync refuses their files
-- when they were built from the retired Tedix marketing starter.
UPDATE cms_sites
SET template_slug = 'marketing'
WHERE template_slug = 'native-marketing';
--> statement-breakpoint
UPDATE apps
SET metadata = json_set(metadata, '$.blogConfig.templateSlug', 'marketing')
WHERE CASE
  WHEN json_valid(metadata) THEN json_extract(metadata, '$.blogConfig.templateSlug')
END = 'native-marketing';
