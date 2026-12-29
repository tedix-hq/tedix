import type { Permission } from "@tedix/auth/rbac-definitions";
import { useOsOperationalContext } from "@/lib/use-os-preferences";

function useHasPermission(permission: Permission): boolean {
	const context = useOsOperationalContext();
	return (context.data?.authority.permissions ?? []).includes(permission);
}

export function useCanReadTediSecrets(): boolean {
	const context = useOsOperationalContext();
	const permissions: readonly string[] =
		context.data?.authority.permissions ?? [];
	return (
		permissions.includes("secrets:manage") || permissions.includes("tools:read")
	);
}

export function useCanManageTediSecrets(): boolean {
	const context = useOsOperationalContext();
	const permissions: readonly string[] =
		context.data?.authority.permissions ?? [];
	return (
		permissions.includes("secrets:manage") ||
		permissions.includes("tools:write")
	);
}

/** Mirrors the human permission plane on the server's `tedis.create`. */
export function useCanCreateTedis(): boolean {
	return useHasPermission("tedis:create");
}

export function useCanManageTedis(): boolean {
	return useHasPermission("tedis:update");
}

export function useCanDeleteTedis(): boolean {
	return useHasPermission("tedis:delete");
}

export const TEDIS_CREATE_DENIED_REASON =
	"To add a tedi, ask an organization owner or admin to do it or to allow you to create tedis.";
export const TEDIS_MANAGE_DENIED_REASON =
	"You can see these settings but not change them. Ask an organization owner or admin if you need a change.";
export const TEDIS_DELETE_DENIED_REASON =
	"To retire a tedi, ask an organization owner or admin.";
export const TEDI_SECRETS_UNKNOWN_REASON =
	"You cannot see which credentials are saved. You need the Manage secrets or Read tools permission.";
export const TEDI_SECRETS_MANAGE_DENIED_REASON =
	"To change credentials, you need the Manage secrets or Write tools permission.";
