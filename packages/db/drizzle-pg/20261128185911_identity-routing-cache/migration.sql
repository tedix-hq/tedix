CREATE FUNCTION advance_identity_routing_cache() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 UPDATE auth_context_cache_state SET version = gen_random_uuid()::text WHERE id = 2;
 RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER identity_routing_api_keys_insert AFTER INSERT ON api_keys
FOR EACH STATEMENT EXECUTE FUNCTION advance_identity_routing_cache();
--> statement-breakpoint
CREATE TRIGGER identity_routing_api_keys_update AFTER UPDATE OF id, created_by, organization_id, name, purpose, key_hash, scopes, environment, ip_allowlist, expires_at, status, previous_key_hash, previous_key_expires_at, revoked_at ON api_keys
FOR EACH ROW EXECUTE FUNCTION advance_identity_routing_cache();
--> statement-breakpoint
CREATE TRIGGER identity_routing_api_keys_delete AFTER DELETE ON api_keys
FOR EACH STATEMENT EXECUTE FUNCTION advance_identity_routing_cache();
--> statement-breakpoint
CREATE TRIGGER identity_routing_organizations_insert AFTER INSERT ON organizations
FOR EACH STATEMENT EXECUTE FUNCTION advance_identity_routing_cache();
--> statement-breakpoint
CREATE TRIGGER identity_routing_organizations_update AFTER UPDATE ON organizations
FOR EACH STATEMENT EXECUTE FUNCTION advance_identity_routing_cache();
--> statement-breakpoint
CREATE TRIGGER identity_routing_organizations_delete AFTER DELETE ON organizations
FOR EACH STATEMENT EXECUTE FUNCTION advance_identity_routing_cache();
--> statement-breakpoint
CREATE TRIGGER identity_routing_organization_members_insert AFTER INSERT ON organization_members
FOR EACH STATEMENT EXECUTE FUNCTION advance_identity_routing_cache();
--> statement-breakpoint
CREATE TRIGGER identity_routing_organization_members_update AFTER UPDATE ON organization_members
FOR EACH STATEMENT EXECUTE FUNCTION advance_identity_routing_cache();
--> statement-breakpoint
CREATE TRIGGER identity_routing_organization_members_delete AFTER DELETE ON organization_members
FOR EACH STATEMENT EXECUTE FUNCTION advance_identity_routing_cache();
--> statement-breakpoint
CREATE TRIGGER identity_routing_principal_identities_insert AFTER INSERT ON principal_identities
FOR EACH STATEMENT EXECUTE FUNCTION advance_identity_routing_cache();
--> statement-breakpoint
CREATE TRIGGER identity_routing_principal_identities_update AFTER UPDATE ON principal_identities
FOR EACH STATEMENT EXECUTE FUNCTION advance_identity_routing_cache();
--> statement-breakpoint
CREATE TRIGGER identity_routing_principal_identities_delete AFTER DELETE ON principal_identities
FOR EACH STATEMENT EXECUTE FUNCTION advance_identity_routing_cache();
--> statement-breakpoint
CREATE TRIGGER identity_routing_apps_insert AFTER INSERT ON apps
FOR EACH STATEMENT EXECUTE FUNCTION advance_identity_routing_cache();
--> statement-breakpoint
CREATE TRIGGER identity_routing_apps_update AFTER UPDATE ON apps
FOR EACH STATEMENT EXECUTE FUNCTION advance_identity_routing_cache();
--> statement-breakpoint
CREATE TRIGGER identity_routing_apps_delete AFTER DELETE ON apps
FOR EACH STATEMENT EXECUTE FUNCTION advance_identity_routing_cache();
--> statement-breakpoint
CREATE TRIGGER identity_routing_users_insert AFTER INSERT ON users
FOR EACH STATEMENT EXECUTE FUNCTION advance_identity_routing_cache();
--> statement-breakpoint
CREATE TRIGGER identity_routing_users_update AFTER UPDATE OF id, email, name ON users
FOR EACH STATEMENT EXECUTE FUNCTION advance_identity_routing_cache();
--> statement-breakpoint
CREATE TRIGGER identity_routing_users_delete AFTER DELETE ON users
FOR EACH STATEMENT EXECUTE FUNCTION advance_identity_routing_cache();
--> statement-breakpoint
INSERT INTO auth_context_cache_state (id, version) VALUES (2, gen_random_uuid()::text);
