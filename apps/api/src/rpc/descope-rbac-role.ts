import { isTenantGrantablePermission } from "@tedix/auth/rbac";

/**
 * Read a member's stored permission overrides, discarding anything a tenant
 * administrator was never allowed to grant.
 *
 * Filtering on READ as well as on write is deliberate: a row written before
 * this boundary existed, or edited by any path that bypasses the API, must not
 * become authority. `platform:admin` in this column has to be inert.
 */
export function readMemberOverrides(member: unknown): readonly string[] {
	const raw = (member as { customPermissions?: unknown } | undefined)
		?.customPermissions;
	if (!Array.isArray(raw)) return [];
	return raw.filter(
		(entry): entry is string =>
			typeof entry === "string" && isTenantGrantablePermission(entry),
	);
}

const TEDIX_RBAC_ROLE_PRIORITY = ["owner", "admin"] as const;
const TEDIX_RBAC_FALLBACK_ROLE_PRIORITY = ["member", "viewer"] as const;
const DESCOPE_TENANT_ADMIN_ROLES = new Set(["Admin", "admin"]);

export function resolveTedixRbacRoleFromDescopeRoles(
	roles: readonly string[],
): string | undefined {
	for (const preferredRole of TEDIX_RBAC_ROLE_PRIORITY) {
		if (roles.includes(preferredRole)) return preferredRole;
	}

	if (roles.some((role) => DESCOPE_TENANT_ADMIN_ROLES.has(role))) {
		return "admin";
	}

	for (const fallbackRole of TEDIX_RBAC_FALLBACK_ROLE_PRIORITY) {
		if (roles.includes(fallbackRole)) return fallbackRole;
	}

	return undefined;
}
