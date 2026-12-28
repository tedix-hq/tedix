-- tedix: destructive-reviewed Work-Item: d55e2d5e-f081-4f5c-a323-b4084ffb09de
-- Ends the one membership that belongs to a tedi's own sign-in, then drops
-- organization_members.descope_user_id. The owner approved both on Work
-- 6d9a2fac. One platform_cron_checkpoints row, which no API returns, keeps
-- every old value and the seat's row without its email, name and picture;
-- those stay on the ended membership. Every member can read audit events, so
-- the event names only the membership.
-- One transaction: if a check fails or the lock is not granted within five
-- seconds, nothing changes.
DO $$
DECLARE
	copy_key constant text := 'member-sign-in-column-copy';
	seats bigint;
	locked_out bigint;
	with_value bigint;
	kept bigint;
BEGIN
	PERFORM set_config('lock_timeout', '5s', true);
	LOCK TABLE public.organization_members IN ACCESS EXCLUSIVE MODE;

	SELECT count(*) INTO seats FROM public.organization_members m
	WHERE m.status = 'active' AND m.user_id IS NULL
		AND EXISTS (SELECT 1 FROM public.tedis t WHERE t.descope_user_id = m.descope_user_id);
	IF seats > 1 THEN
		RAISE EXCEPTION 'Cannot end the tedi seat: found % such memberships, not the approved 1', seats;
	END IF;
	-- Anyone else whose sign-in only this column still names would be locked out.
	SELECT count(*) INTO locked_out FROM public.organization_members m
	WHERE m.status = 'active' AND m.descope_user_id IS NOT NULL
		AND m.descope_user_id IS DISTINCT FROM m.user_id
		AND NOT EXISTS (SELECT 1 FROM public.tedis t
			WHERE m.user_id IS NULL AND t.descope_user_id = m.descope_user_id)
		AND NOT EXISTS (SELECT 1 FROM public.principal_identities i
			WHERE i.principal_type = 'user' AND i.principal_id = m.user_id
				AND i.provider = 'descope' AND i.status = 'active'
				AND i.subject = m.descope_user_id);
	IF locked_out > 0 THEN
		RAISE EXCEPTION 'Cannot drop descope_user_id: % active members have no matching sign-in identity', locked_out;
	END IF;

	INSERT INTO public.platform_cron_checkpoints (schedule_id, through, cursor)
	SELECT copy_key, to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
		jsonb_build_object(
			'workItemId', 'd55e2d5e-f081-4f5c-a323-b4084ffb09de',
			'memberships', coalesce(jsonb_agg(jsonb_build_object(
				'id', m.id, 'descope_user_id', m.descope_user_id, 'status', m.status
			) ORDER BY m.id), '[]'::jsonb),
			'endedSeats', coalesce(jsonb_agg(to_jsonb(m) - 'email' - 'name' - 'avatar_url') FILTER (
				WHERE m.status = 'active' AND m.user_id IS NULL
					AND EXISTS (SELECT 1 FROM public.tedis t WHERE t.descope_user_id = m.descope_user_id)
			), '[]'::jsonb)
		)
	FROM public.organization_members m
	HAVING count(m.descope_user_id) > 0;

	SELECT count(descope_user_id) INTO with_value FROM public.organization_members;
	SELECT count(*) INTO kept
	FROM public.platform_cron_checkpoints c
	CROSS JOIN LATERAL jsonb_to_recordset(c.cursor -> 'memberships') AS k(id text, descope_user_id text)
	JOIN public.organization_members m ON m.id = k.id AND m.descope_user_id = k.descope_user_id
	WHERE c.schedule_id = copy_key;
	IF kept <> with_value THEN
		RAISE EXCEPTION 'Cannot drop descope_user_id: the copy holds % of % values', kept, with_value;
	END IF;

	INSERT INTO public.audit_delivery_outbox
		(id, organization_id, actor_id, actor_type, action, resource_type, resource_id, metadata, timestamp)
	SELECT gen_random_uuid()::text, m.organization_id,
		'migration:20261228035855_drop-member-column-keep-copy', 'service',
		'member.seat_ended', 'organization_member', m.id,
		jsonb_build_object(
			'workItemId', 'd55e2d5e-f081-4f5c-a323-b4084ffb09de',
			'reason', 'This seat belonged to a tedi''s own sign-in, not to a person.'
		), now()
	FROM public.organization_members m
	WHERE m.status = 'active' AND m.user_id IS NULL
		AND EXISTS (SELECT 1 FROM public.tedis t WHERE t.descope_user_id = m.descope_user_id);

	UPDATE public.organization_members m
	SET status = 'deactivated',
		updated_at = to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
	WHERE m.status = 'active' AND m.user_id IS NULL
		AND EXISTS (SELECT 1 FROM public.tedis t WHERE t.descope_user_id = m.descope_user_id);
END;
$$;--> statement-breakpoint
DROP INDEX "uniq_org_member";--> statement-breakpoint
DROP INDEX "idx_org_members_user";--> statement-breakpoint
ALTER TABLE "organization_members" DROP COLUMN "descope_user_id";
