-- Accounts that differ only in the +tag of their address got the same name from
-- the previous migration. Add the tag in brackets; names people saved stay.
UPDATE users
SET
	name = name || ' (' || btrim(regexp_replace(substring(split_part(lower(email), '@', 1) FROM '\+(.*)$'), '[^[:alnum:]]+', ' ', 'g')) || ')',
	updated_at = to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
WHERE profile_revision = 1
	AND split_part(email, '@', 1) ~ '\+.*[[:alnum:]]'
	AND name = initcap(btrim(regexp_replace(split_part(split_part(email, '@', 1), '+', 1), '[^[:alnum:]]+', ' ', 'g')));
