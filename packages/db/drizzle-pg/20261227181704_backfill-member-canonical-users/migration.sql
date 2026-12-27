-- Approved once on Work 6d9a2fac: link the one member whose sign-in already
-- maps to a user, and return the never-used memberships with no mapping to
-- invited. Any other count than 1 and 8 writes nothing and only warns, so a
-- drifted database (or an empty one) never blocks a release.
-- Undo, while descope_user_id still exists:
--   UPDATE public.organization_members SET user_id = NULL
--     WHERE updated_at = '2026-12-27T12:00:00.001Z';
--   UPDATE public.organization_members SET status = 'active'
--     WHERE status = 'invited' AND user_id IS NULL
--     AND updated_at = '2026-12-27T12:00:00.002Z';
DO $$
DECLARE
  linked integer;
  reinvited integer;
BEGIN
  UPDATE public.organization_members AS m
  SET user_id = i.principal_id, updated_at = '2026-12-27T12:00:00.001Z'
  FROM public.principal_identities AS i
  JOIN public.users AS u ON u.id = i.principal_id
  WHERE m.kind = 'human' AND m.status = 'active' AND m.user_id IS NULL
    AND i.provider = 'descope' AND i.principal_type = 'user'
    AND i.status = 'active' AND i.subject = m.descope_user_id
    AND NOT EXISTS (SELECT 1 FROM public.organization_members o
      WHERE o.organization_id = m.organization_id AND o.user_id = i.principal_id);
  GET DIAGNOSTICS linked = ROW_COUNT;

  UPDATE public.organization_members AS m
  SET status = 'invited', updated_at = '2026-12-27T12:00:00.002Z'
  WHERE m.kind = 'human' AND m.status = 'active' AND m.user_id IS NULL
    AND m.last_active_at IS NULL AND m.invite_accepted_at IS NULL
    AND NOT EXISTS (SELECT 1 FROM public.tedis t WHERE t.descope_user_id = m.descope_user_id)
    AND NOT EXISTS (SELECT 1 FROM public.users u WHERE u.id = m.descope_user_id)
    AND NOT EXISTS (SELECT 1 FROM public.principal_identities i
      WHERE i.principal_type = 'user' AND i.subject = m.descope_user_id);
  GET DIAGNOSTICS reinvited = ROW_COUNT;

  IF linked <> 1 OR reinvited <> 8 THEN
    RAISE EXCEPTION 'member backfill expected 1 linked and 8 re-invited, found % and %', linked, reinvited;
  END IF;
EXCEPTION WHEN raise_exception THEN
  RAISE WARNING '%; nothing written', SQLERRM;
END $$;
