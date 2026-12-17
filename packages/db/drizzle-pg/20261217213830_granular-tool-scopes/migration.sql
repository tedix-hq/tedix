-- Move app tool requirements off the nine bare capability scopes so their
-- readers can go (Work 07aeeb7a, owner approval 39c53aff). Mirrors the D1
-- migration 20261217213748. A bare mcp:<area> becomes mcp:<area>.write, the
-- scope new installs write for the same tools. Duplicates collapse in their
-- first position. Bare-scope descriptions are dropped: nothing grants them.
UPDATE apps AS a
SET metadata = jsonb_set(a.metadata, '{mcpConfig,toolScopes}', (
  SELECT jsonb_object_agg(t.key, CASE
    WHEN jsonb_typeof(t.value) = 'array' THEN (
      SELECT COALESCE(jsonb_agg(m.scope ORDER BY m.first_position), '[]'::jsonb)
      FROM (
        SELECT x.scope, min(e.position) AS first_position
        FROM jsonb_array_elements(t.value) WITH ORDINALITY AS e(element, position)
        CROSS JOIN LATERAL (SELECT CASE
          WHEN jsonb_typeof(e.element) = 'string'
            AND e.element #>> '{}' ~ '^mcp:(tedis|apps|memory|skills|content|catalog|observe|messaging|settings)$'
          THEN to_jsonb((e.element #>> '{}') || '.write')
          ELSE e.element END AS scope) AS x
        GROUP BY x.scope) AS m)
    ELSE t.value END)
  FROM jsonb_each(a.metadata #> '{mcpConfig,toolScopes}') AS t))
WHERE jsonb_typeof(a.metadata #> '{mcpConfig,toolScopes}') = 'object'
  AND EXISTS (
    SELECT 1
    FROM jsonb_each(a.metadata #> '{mcpConfig,toolScopes}') AS t
    CROSS JOIN LATERAL jsonb_array_elements(CASE
      WHEN jsonb_typeof(t.value) = 'array' THEN t.value ELSE '[]'::jsonb END) AS e(element)
    WHERE jsonb_typeof(e.element) = 'string'
      AND e.element #>> '{}' ~ '^mcp:(tedis|apps|memory|skills|content|catalog|observe|messaging|settings)$');
--> statement-breakpoint
UPDATE apps
SET metadata = jsonb_set(metadata, '{mcpConfig,scopeDescriptions}',
  (metadata #> '{mcpConfig,scopeDescriptions}')
    - 'mcp:tedis' - 'mcp:apps' - 'mcp:memory' - 'mcp:skills' - 'mcp:content'
    - 'mcp:catalog' - 'mcp:observe' - 'mcp:messaging' - 'mcp:settings')
WHERE jsonb_typeof(metadata #> '{mcpConfig,scopeDescriptions}') = 'object'
  AND (metadata #> '{mcpConfig,scopeDescriptions}') ?| ARRAY[
    'mcp:tedis', 'mcp:apps', 'mcp:memory', 'mcp:skills', 'mcp:content',
    'mcp:catalog', 'mcp:observe', 'mcp:messaging', 'mcp:settings'];
