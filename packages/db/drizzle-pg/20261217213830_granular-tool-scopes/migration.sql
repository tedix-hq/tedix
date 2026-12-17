-- Move app tool requirements off the nine bare capability scopes so their
-- readers can go (Work 07aeeb7a, owner approval 39c53aff). Mirrors the D1
-- migration 20261217213748. A bare mcp:<area> becomes mcp:<area>.write, the
-- scope new installs write for the same tools. Duplicates collapse in their
-- first position. Bare-scope descriptions are dropped: nothing grants them.
--
-- One UPDATE writes each row once. Production holds apps rows whose
-- catalog_app_id has no catalog row; Postgres skips the foreign key check for
-- an unchanged key only on a row's first write in a transaction, so a second
-- statement touching the same row failed apps_catalog_app_id_app_catalog_id_fk
-- (Ship, 17 Dec 22:19Z).
WITH rewritten AS (
  SELECT a.id, CASE
    WHEN jsonb_typeof(a.metadata #> '{mcpConfig,toolScopes}') = 'object'
      AND EXISTS (
        SELECT 1
        FROM jsonb_each(a.metadata #> '{mcpConfig,toolScopes}') AS t
        CROSS JOIN LATERAL jsonb_array_elements(CASE
          WHEN jsonb_typeof(t.value) = 'array' THEN t.value ELSE '[]'::jsonb END) AS e(element)
        WHERE jsonb_typeof(e.element) = 'string'
          AND e.element #>> '{}' ~ '^mcp:(tedis|apps|memory|skills|content|catalog|observe|messaging|settings)$')
    THEN jsonb_set(a.metadata, '{mcpConfig,toolScopes}', (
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
    ELSE a.metadata END AS metadata
  FROM apps AS a
), described AS (
  SELECT r.id, CASE
    WHEN jsonb_typeof(r.metadata #> '{mcpConfig,scopeDescriptions}') = 'object'
      AND (r.metadata #> '{mcpConfig,scopeDescriptions}') ?| ARRAY[
        'mcp:tedis', 'mcp:apps', 'mcp:memory', 'mcp:skills', 'mcp:content',
        'mcp:catalog', 'mcp:observe', 'mcp:messaging', 'mcp:settings']
    THEN jsonb_set(r.metadata, '{mcpConfig,scopeDescriptions}',
      (r.metadata #> '{mcpConfig,scopeDescriptions}')
        - 'mcp:tedis' - 'mcp:apps' - 'mcp:memory' - 'mcp:skills' - 'mcp:content'
        - 'mcp:catalog' - 'mcp:observe' - 'mcp:messaging' - 'mcp:settings')
    ELSE r.metadata END AS metadata
  FROM rewritten AS r
)
UPDATE apps AS a
SET metadata = d.metadata
FROM described AS d
WHERE a.id = d.id
  AND a.metadata IS DISTINCT FROM d.metadata;
