-- Memberships name their person by user_id; the subject that person signs in
-- with is read from principal_identities. New rows leave descope_user_id empty.
-- The column goes in 20261228025458, once the code that read it is replaced.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
ALTER TABLE "organization_members" ALTER COLUMN "descope_user_id" DROP NOT NULL;--> statement-breakpoint
CREATE INDEX "idx_principal_identity_subject" ON "principal_identities" ("subject");--> statement-breakpoint
DROP TRIGGER auth_context_cache_organization_members_update ON organization_members;--> statement-breakpoint
CREATE TRIGGER auth_context_cache_organization_members_update AFTER UPDATE OF organization_id, user_id, kind, role, status, custom_permissions, updated_at ON organization_members
FOR EACH ROW
EXECUTE FUNCTION advance_auth_context_cache();
