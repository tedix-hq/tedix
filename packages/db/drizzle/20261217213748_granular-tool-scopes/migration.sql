-- Move app tool requirements off the nine bare capability scopes so their
-- readers can go (Work 07aeeb7a, owner approval 39c53aff). A bare
-- mcp:<area> becomes mcp:<area>.write, the scope new installs write for the
-- same tools. Duplicates collapse in their first position. Bare-scope
-- descriptions are dropped: nothing grants them.
UPDATE apps
SET metadata = json_set(metadata, '$.mcpConfig.toolScopes', (
  SELECT json_group_object(t.key, CASE
    WHEN t.type = 'array' THEN (
      SELECT json_group_array(json(m.scope)) FROM (
        SELECT x.scope, min(x.position) AS first_position FROM (
          SELECT e.id AS position, CASE
            WHEN e.type = 'text' AND e.value IN ('mcp:tedis', 'mcp:apps',
              'mcp:memory', 'mcp:skills', 'mcp:content', 'mcp:catalog',
              'mcp:observe', 'mcp:messaging', 'mcp:settings')
            THEN json_quote(e.value || '.write')
            WHEN e.type = 'text' THEN json_quote(e.value)
            WHEN e.type IN ('true', 'false', 'null') THEN e.type
            WHEN e.type IN ('object', 'array') THEN e.value
            ELSE CAST(e.value AS TEXT) END AS scope
          FROM json_each(t.value) AS e) AS x
        GROUP BY x.scope
        ORDER BY first_position) AS m)
    ELSE t.value END)
  FROM json_each(json_extract(apps.metadata, '$.mcpConfig.toolScopes')) AS t))
WHERE CASE WHEN json_valid(metadata) THEN
    json_type(metadata, '$.mcpConfig.toolScopes') = 'object'
    AND EXISTS (
      SELECT 1
      FROM json_each(json_extract(apps.metadata, '$.mcpConfig.toolScopes')) AS t,
        json_each(CASE WHEN t.type = 'array' THEN t.value ELSE '[]' END) AS e
      WHERE e.type = 'text' AND e.value IN ('mcp:tedis', 'mcp:apps',
        'mcp:memory', 'mcp:skills', 'mcp:content', 'mcp:catalog',
        'mcp:observe', 'mcp:messaging', 'mcp:settings'))
  ELSE 0 END;
--> statement-breakpoint
UPDATE apps
SET metadata = json_remove(metadata,
  '$.mcpConfig.scopeDescriptions."mcp:tedis"',
  '$.mcpConfig.scopeDescriptions."mcp:apps"',
  '$.mcpConfig.scopeDescriptions."mcp:memory"',
  '$.mcpConfig.scopeDescriptions."mcp:skills"',
  '$.mcpConfig.scopeDescriptions."mcp:content"',
  '$.mcpConfig.scopeDescriptions."mcp:catalog"',
  '$.mcpConfig.scopeDescriptions."mcp:observe"',
  '$.mcpConfig.scopeDescriptions."mcp:messaging"',
  '$.mcpConfig.scopeDescriptions."mcp:settings"')
WHERE CASE WHEN json_valid(metadata) THEN
    json_type(metadata, '$.mcpConfig.scopeDescriptions') = 'object'
    AND EXISTS (
      SELECT 1
      FROM json_each(json_extract(apps.metadata, '$.mcpConfig.scopeDescriptions')) AS d
      WHERE d.key IN ('mcp:tedis', 'mcp:apps', 'mcp:memory', 'mcp:skills',
        'mcp:content', 'mcp:catalog', 'mcp:observe', 'mcp:messaging',
        'mcp:settings'))
  ELSE 0 END;
