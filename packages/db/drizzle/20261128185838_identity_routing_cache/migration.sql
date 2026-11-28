CREATE TRIGGER identity_routing_api_keys_insert AFTER INSERT ON api_keys
BEGIN
 UPDATE auth_context_cache_state SET version = lower(hex(randomblob(16))) WHERE id = 2;
END;
--> statement-breakpoint
CREATE TRIGGER identity_routing_api_keys_update AFTER UPDATE OF id, created_by, organization_id, name, purpose, key_hash, scopes, environment, ip_allowlist, expires_at, status, previous_key_hash, previous_key_expires_at, revoked_at ON api_keys
BEGIN
 UPDATE auth_context_cache_state SET version = lower(hex(randomblob(16))) WHERE id = 2;
END;
--> statement-breakpoint
CREATE TRIGGER identity_routing_api_keys_delete AFTER DELETE ON api_keys
BEGIN
 UPDATE auth_context_cache_state SET version = lower(hex(randomblob(16))) WHERE id = 2;
END;
--> statement-breakpoint
CREATE TRIGGER identity_routing_organizations_insert AFTER INSERT ON organizations
BEGIN
 UPDATE auth_context_cache_state SET version = lower(hex(randomblob(16))) WHERE id = 2;
END;
--> statement-breakpoint
CREATE TRIGGER identity_routing_organizations_update AFTER UPDATE ON organizations
BEGIN
 UPDATE auth_context_cache_state SET version = lower(hex(randomblob(16))) WHERE id = 2;
END;
--> statement-breakpoint
CREATE TRIGGER identity_routing_organizations_delete AFTER DELETE ON organizations
BEGIN
 UPDATE auth_context_cache_state SET version = lower(hex(randomblob(16))) WHERE id = 2;
END;
--> statement-breakpoint
CREATE TRIGGER identity_routing_organization_members_insert AFTER INSERT ON organization_members
BEGIN
 UPDATE auth_context_cache_state SET version = lower(hex(randomblob(16))) WHERE id = 2;
END;
--> statement-breakpoint
CREATE TRIGGER identity_routing_organization_members_update AFTER UPDATE ON organization_members
BEGIN
 UPDATE auth_context_cache_state SET version = lower(hex(randomblob(16))) WHERE id = 2;
END;
--> statement-breakpoint
CREATE TRIGGER identity_routing_organization_members_delete AFTER DELETE ON organization_members
BEGIN
 UPDATE auth_context_cache_state SET version = lower(hex(randomblob(16))) WHERE id = 2;
END;
--> statement-breakpoint
CREATE TRIGGER identity_routing_principal_identities_insert AFTER INSERT ON principal_identities
BEGIN
 UPDATE auth_context_cache_state SET version = lower(hex(randomblob(16))) WHERE id = 2;
END;
--> statement-breakpoint
CREATE TRIGGER identity_routing_principal_identities_update AFTER UPDATE ON principal_identities
BEGIN
 UPDATE auth_context_cache_state SET version = lower(hex(randomblob(16))) WHERE id = 2;
END;
--> statement-breakpoint
CREATE TRIGGER identity_routing_principal_identities_delete AFTER DELETE ON principal_identities
BEGIN
 UPDATE auth_context_cache_state SET version = lower(hex(randomblob(16))) WHERE id = 2;
END;
--> statement-breakpoint
CREATE TRIGGER identity_routing_apps_insert AFTER INSERT ON apps
BEGIN
 UPDATE auth_context_cache_state SET version = lower(hex(randomblob(16))) WHERE id = 2;
END;
--> statement-breakpoint
CREATE TRIGGER identity_routing_apps_update AFTER UPDATE ON apps
BEGIN
 UPDATE auth_context_cache_state SET version = lower(hex(randomblob(16))) WHERE id = 2;
END;
--> statement-breakpoint
CREATE TRIGGER identity_routing_apps_delete AFTER DELETE ON apps
BEGIN
 UPDATE auth_context_cache_state SET version = lower(hex(randomblob(16))) WHERE id = 2;
END;
--> statement-breakpoint
CREATE TRIGGER identity_routing_users_insert AFTER INSERT ON users
BEGIN
 UPDATE auth_context_cache_state SET version = lower(hex(randomblob(16))) WHERE id = 2;
END;
--> statement-breakpoint
CREATE TRIGGER identity_routing_users_update AFTER UPDATE OF id, email, name ON users
BEGIN
 UPDATE auth_context_cache_state SET version = lower(hex(randomblob(16))) WHERE id = 2;
END;
--> statement-breakpoint
CREATE TRIGGER identity_routing_users_delete AFTER DELETE ON users
BEGIN
 UPDATE auth_context_cache_state SET version = lower(hex(randomblob(16))) WHERE id = 2;
END;
--> statement-breakpoint
INSERT INTO auth_context_cache_state (id, version) VALUES (2, lower(hex(randomblob(16))));
