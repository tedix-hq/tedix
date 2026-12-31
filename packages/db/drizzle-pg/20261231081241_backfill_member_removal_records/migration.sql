-- Historical audit events record the removal, but do not establish an item-level handover.
INSERT INTO member_removal_records (
	id, organization_id, member_id, name, email, role, removed_at, removed_by, removed_by_id
)
SELECT
	event.id,
	event.organization_id,
	event.resource_id,
	member.name,
	coalesce(nullif(event.metadata->>'email', ''), member.email),
	member.role,
	to_char(event.timestamp AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
	coalesce(nullif(trim(remover.name), ''), remover.email, event.actor_id),
	event.actor_id
FROM audit_events event
JOIN organizations org ON org.id = event.organization_id
LEFT JOIN organization_members member
	ON member.id = event.resource_id AND member.organization_id = event.organization_id
LEFT JOIN organization_members remover
	ON remover.user_id = event.actor_id AND remover.organization_id = event.organization_id
	AND event.actor_type = 'user'
WHERE event.action = 'member.removed'
	AND event.resource_type = 'organization_member'
	AND event.resource_id IS NOT NULL
	AND (member.kind = 'human' OR member.id IS NULL)
	AND coalesce(nullif(event.metadata->>'email', ''), member.email) IS NOT NULL
ON CONFLICT (id) DO NOTHING;
