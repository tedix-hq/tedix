-- New organization gateways hold file_reads: [mcp:apps.read] so a tedi can open
-- files. This adds it to one existing gateway, to be read back before the rest.
UPDATE apps SET metadata = jsonb_set(
	metadata,
	'{mcpConfig,toolScopes,file_reads}',
	coalesce(metadata #> '{mcpConfig,toolScopes,file_reads}', '[]'::jsonb) || '["mcp:apps.read"]'::jsonb
)
WHERE id = (
	-- The oldest gateway with a tedi where no other entry already reads files,
	-- so that its tedi sign-in clients actually change and can be read back.
	SELECT candidate.id FROM apps candidate
	WHERE candidate.slug LIKE '%-unified'
		AND jsonb_path_exists(candidate.metadata, '$.mcpConfig.toolScopes.*[*] ? (@ == "mcp:apps.write")')
		AND NOT jsonb_path_exists(candidate.metadata #- '{mcpConfig,toolScopes,file_reads}', '$.mcpConfig.toolScopes.*[*] ? (@ == "mcp:apps.read")')
		AND EXISTS (SELECT 1 FROM tedis WHERE tedis.organization_id = candidate.organization_id)
	ORDER BY candidate.created_at, candidate.id
	LIMIT 1
)
	AND NOT jsonb_path_exists(metadata, '$.mcpConfig.toolScopes.file_reads[*] ? (@ == "mcp:apps.read")');
