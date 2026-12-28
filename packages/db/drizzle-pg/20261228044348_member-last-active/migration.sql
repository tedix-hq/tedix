-- organization_members.last_active_at now records real use, at most hourly.
-- Until now it only ever held the invitation acceptance time, which stays in
-- invite_accepted_at. The routing cache trigger must not fire on those hourly
-- writes: it flushes every cached identity, even when no row matches. A new
-- membership column that sign-in reads has to be added to this list.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
DROP TRIGGER identity_routing_organization_members_update ON organization_members;--> statement-breakpoint
CREATE TRIGGER identity_routing_organization_members_update AFTER UPDATE OF id, organization_id, user_id, email, name, avatar_url, kind, represented_user_id, role, custom_permissions, status, invited_at, invite_accepted_at, invited_by, created_at, updated_at ON organization_members
FOR EACH STATEMENT EXECUTE FUNCTION advance_identity_routing_cache();--> statement-breakpoint
UPDATE organization_members SET last_active_at = NULL WHERE last_active_at = invite_accepted_at;
