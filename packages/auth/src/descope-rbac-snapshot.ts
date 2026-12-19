/** A permission as returned by `management.permission.loadAll()`. */
export interface DescopePermissionSnapshot {
	name: string;
	description?: string;
}

/** A role normalized from `management.role.loadAll()`. */
export interface DescopeRoleSnapshot {
	name: string;
	description?: string;
	permissionNames: string[];
}

export interface DescopeRbacSnapshot {
	permissions: DescopePermissionSnapshot[];
	roles: DescopeRoleSnapshot[];
}

/**
 * Union both Descope spellings so the snapshot retains every existing grant.
 * Role updates replace the grant set, so missing one here could remove it.
 */
export function readDescopeRolePermissionNames(role: {
	permissionNames?: string[] | null;
	permissionsNames?: string[] | null;
}): string[] {
	return [
		...new Set([
			...(role.permissionNames ?? []),
			...(role.permissionsNames ?? []),
		]),
	].sort();
}
