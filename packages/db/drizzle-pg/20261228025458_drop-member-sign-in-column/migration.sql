-- tedix: destructive-reviewed Work-Item: d55e2d5e-f081-4f5c-a323-b4084ffb09de
-- Ends the one membership that belongs to a tedi's own sign-in, then drops
-- organization_members.descope_user_id. The owner approved both on Work
-- 6d9a2fac. The seat's full row is kept in audit_events as member.seat_ended.
-- One transaction: if a check fails or the lock is not granted within five
-- seconds, nothing changes.
DO $$
DECLARE
	seats bigint;
	locked_out bigint;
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

	INSERT INTO public.audit_events
		(id, organization_id, actor_id, actor_type, action, resource_type, resource_id, metadata, timestamp)
	SELECT gen_random_uuid()::text, m.organization_id,
		'migration:20261228025458_drop-member-sign-in-column', 'system',
		'member.seat_ended', 'organization_member', m.id,
		jsonb_build_object(
			'workItemId', 'd55e2d5e-f081-4f5c-a323-b4084ffb09de',
			'reason', 'This seat belonged to a tedi''s own sign-in, not to a person.',
			'membership', to_jsonb(m)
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
