-- Adds file_reads: [mcp:apps.read] to every other existing organization gateway
-- that allows mcp:apps.write, as new gateways already hold it. Safe to run twice.
UPDATE apps SET metadata = jsonb_set(
	metadata,
	'{mcpConfig,toolScopes,file_reads}',
	coalesce(metadata #> '{mcpConfig,toolScopes,file_reads}', '[]'::jsonb) || '["mcp:apps.read"]'::jsonb
)
WHERE slug LIKE '%-unified'
	AND jsonb_path_exists(metadata, '$.mcpConfig.toolScopes.*[*] ? (@ == "mcp:apps.write")')
	AND NOT jsonb_path_exists(metadata, '$.mcpConfig.toolScopes.file_reads[*] ? (@ == "mcp:apps.read")');
