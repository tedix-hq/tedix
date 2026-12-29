-- Sign-in and app records are read straight from the database now, so nothing
-- reads the routing cache version these triggers advanced on every write.
SET LOCAL lock_timeout = '2s';--> statement-breakpoint
DROP TRIGGER identity_routing_api_keys_insert ON api_keys;--> statement-breakpoint
DROP TRIGGER identity_routing_api_keys_update ON api_keys;--> statement-breakpoint
DROP TRIGGER identity_routing_api_keys_delete ON api_keys;--> statement-breakpoint
DROP TRIGGER identity_routing_organizations_insert ON organizations;--> statement-breakpoint
DROP TRIGGER identity_routing_organizations_update ON organizations;--> statement-breakpoint
DROP TRIGGER identity_routing_organizations_delete ON organizations;--> statement-breakpoint
DROP TRIGGER identity_routing_organization_members_insert ON organization_members;--> statement-breakpoint
DROP TRIGGER identity_routing_organization_members_update ON organization_members;--> statement-breakpoint
DROP TRIGGER identity_routing_organization_members_delete ON organization_members;--> statement-breakpoint
DROP TRIGGER identity_routing_principal_identities_insert ON principal_identities;--> statement-breakpoint
DROP TRIGGER identity_routing_principal_identities_update ON principal_identities;--> statement-breakpoint
DROP TRIGGER identity_routing_principal_identities_delete ON principal_identities;--> statement-breakpoint
DROP TRIGGER identity_routing_apps_insert ON apps;--> statement-breakpoint
DROP TRIGGER identity_routing_apps_update ON apps;--> statement-breakpoint
DROP TRIGGER identity_routing_apps_delete ON apps;--> statement-breakpoint
DROP TRIGGER identity_routing_users_insert ON users;--> statement-breakpoint
DROP TRIGGER identity_routing_users_update ON users;--> statement-breakpoint
DROP TRIGGER identity_routing_users_delete ON users;--> statement-breakpoint
DROP FUNCTION advance_identity_routing_cache();
