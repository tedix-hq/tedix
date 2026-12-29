ALTER TABLE "users" ADD COLUMN "name_made_up" boolean DEFAULT false NOT NULL;--> statement-breakpoint
-- Mark the names Tedix made on 29 December 2026. A person whose own name reads
-- the same and who has signed in since is marked too, until their next sign-in.
UPDATE users
SET name_made_up = true
FROM (
	SELECT
		id,
		initcap(btrim(regexp_replace(split_part(split_part(email, '@', 1), '+', 1), '[^[:alnum:]]+', ' ', 'g'))) AS name,
		btrim(regexp_replace(coalesce(substring(split_part(lower(email), '@', 1) FROM '\+(.*)$'), ''), '[^[:alnum:]]+', ' ', 'g')) AS tag
	FROM users
) AS made
WHERE made.id = users.id
	AND users.profile_revision = 1
	AND users.updated_at >= '2026-12-29T21:50'
	AND users.name IN (made.name, made.name || ' (' || made.tag || ')');
