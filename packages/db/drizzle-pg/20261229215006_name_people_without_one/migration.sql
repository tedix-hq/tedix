-- Give everyone without a name the one new people now start with: the part of
-- their address before the @, written as a name. Names people chose stay.
-- The profile trigger copies it to their memberships.
UPDATE users
SET
	name = initcap(btrim(regexp_replace(split_part(split_part(email, '@', 1), '+', 1), '[^[:alnum:]]+', ' ', 'g'))),
	updated_at = to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
WHERE (name IS NULL OR btrim(name) = '' OR lower(btrim(name)) = lower(email))
	AND email NOT LIKE '%@identity.invalid'
	AND split_part(split_part(email, '@', 1), '+', 1) ~ '[[:alnum:]]';
--> statement-breakpoint
-- Memberships whose own copy stayed empty while the profile had a name.
UPDATE organization_members AS member
SET
	name = users.name,
	updated_at = to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
FROM users
WHERE users.id = member.user_id
	AND member.kind = 'human'
	AND users.name IS NOT NULL
	AND (member.name IS NULL OR btrim(member.name) = '' OR lower(btrim(member.name)) = lower(member.email));
