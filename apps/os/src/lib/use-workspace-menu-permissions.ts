import { useOsOperationalContext } from "@/lib/use-os-preferences";

/** The organization permissions the workspace handlers use. */
export function useWorkspaceMenuPermissions() {
	const permissions = useOsOperationalContext().data?.authority.permissions;
	return {
		canBuild: permissions?.includes("os:author") ?? false,
		canAdminister: permissions?.includes("os:admin") ?? false,
		canPublish: permissions?.includes("os:publish") ?? false,
	};
}
