/**
 * @tedix/auth - RBAC evaluation helpers
 *
 * Pure checks over the static role and permission model in
 * `./rbac-definitions`. Import constants, types and metadata from there.
 */

import {
	ALL_PERMISSIONS,
	DESCOPE_BUILT_IN_PERMISSIONS,
	PERMISSION_GROUPS,
	PERMISSION_METADATA,
	type Permission,
	type PermissionMetadata,
	ROLE_PERMISSION_GRANTS,
	type Role,
	TENANT_GRANTABLE_PERMISSIONS,
} from "./rbac-definitions";

/** Permissions a role grants, ordered by group then label for rendering. */
export function describeRolePermissions(
	role: Role,
): Array<PermissionMetadata & { permission: Permission }> {
	return [...(ROLE_PERMISSION_GRANTS[role] ?? [])]
		.map((permission) => ({ permission, ...PERMISSION_METADATA[permission] }))
		.sort(
			(left, right) =>
				PERMISSION_GROUPS.indexOf(left.group) -
					PERMISSION_GROUPS.indexOf(right.group) ||
				left.label.localeCompare(right.label),
		);
}

export function isTenantGrantablePermission(
	value: string,
): value is Permission {
	return (TENANT_GRANTABLE_PERMISSIONS as readonly string[]).includes(value);
}

/**
 * Permissions that exist in Descope but that NOTHING can evaluate.
 *
 * A permission is a name guards are written against. One that is neither in
 * `ALL_PERMISSIONS` nor used by Descope itself is inert: it can be granted to a
 * role, it will be minted into a JWT, and no code path will ever ask for it.
 *
 * This is the opposite direction from the provisioning plan, which is
 * deliberately lacks-only because the sync never removes. That asymmetry hid a
 * It prevents a permission that no guard evaluates from appearing as a real
 * capability in the embedded role editor.
 *
 * It matters more now that tenant admins compose roles in Descope's Role
 * Management widget: an inert permission offered in a picker reads as a
 * capability, and granting it does nothing.
 *
 * Informational, never a failure. Only Descope can hold these, so no sync can
 * resolve them — removing one is a deliberate decision about live authorization
 * state, not something a drift report should imply is broken.
 */
export function findUnusableDescopePermissions(
	livePermissionNames: readonly string[],
): string[] {
	const known = new Set<string>([
		...ALL_PERMISSIONS,
		...DESCOPE_BUILT_IN_PERMISSIONS,
	]);
	return [...new Set(livePermissionNames)]
		.filter((name) => !known.has(name))
		.sort();
}

export function roleImpliesPermission(
	roles: readonly string[],
	permission: Permission,
): boolean {
	return roles.some((role) =>
		(ROLE_PERMISSION_GRANTS[role as Role] ?? []).includes(permission),
	);
}

export function hasPermission(
	user: { permissions?: string[]; roles?: string[] },
	permission: Permission,
): boolean {
	const permissions = user.permissions ?? [];
	const roles = user.roles ?? [];

	// Explicit permission grant
	if (permissions.includes(permission)) return true;
	if (roleImpliesPermission(roles, permission)) return true;
	return false;
}
