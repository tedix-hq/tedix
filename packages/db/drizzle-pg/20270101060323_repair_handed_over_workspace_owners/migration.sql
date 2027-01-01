-- Member removal wrote the recipient's canonical user ID to private workspace
-- ownership. The workspace reader uses the person's sign-in subject.
WITH handed_over AS (
	SELECT DISTINCT record.organization_id, item->>'id' AS workspace_id
	FROM member_removal_records record
	CROSS JOIN LATERAL jsonb_array_elements(record.items) item
	WHERE item->>'kind' = 'workspace' AND item->>'newOwner' IS NOT NULL
)
UPDATE os_workspaces workspace
SET owner_user_id = sign_in.subject
FROM handed_over
JOIN organization_members member
	ON member.organization_id = handed_over.organization_id
	AND member.kind = 'human' AND member.status = 'active'
JOIN LATERAL (
	SELECT identity.subject
	FROM principal_identities identity
	WHERE identity.principal_type = 'user' AND identity.principal_id = member.user_id
		AND identity.provider = 'descope' AND identity.status = 'active'
	ORDER BY identity.created_at, identity.id
	LIMIT 1
) sign_in ON true
WHERE workspace.organization_id = handed_over.organization_id
	AND workspace.id = handed_over.workspace_id
	AND workspace.visibility = 'private'
	AND workspace.owner_user_id = member.user_id
	AND workspace.owner_user_id <> sign_in.subject;
